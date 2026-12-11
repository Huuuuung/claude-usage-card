"""Aggregate Claude Code usage from local transcripts into per-day stats.

Reads every ~/.claude/projects/**/*.jsonl, caching each file's parsed
entries in ~/.claude/cache/usage-card.json so only changed files are
re-read. The cache also keeps files Claude Code has since cleaned up, so
history older than the transcript retention period is not lost.

Prints one JSON object on stdout: { generatedAt, today, files, days: { "YYYY-MM-DD": DayStat },
sessions: [[title, project]] by the session indices the days use },
days and today in this computer's local time.
"""
import datetime as dt
import glob
import json
import os
import sys
import time

CACHE_VERSION = 5

# A session Claude Code started to carry on another, after compacting it or on resuming it, is the same
# conversation. Forks, sessions one launched and a cleared start are conversations of their own.
CONTINUES = ("compact", "resume")

# Standard API prices, US$ per million tokens: (input, output, cache read). Longest matching prefix wins.
# Cache writes cost 1.25x input for the 5-minute cache and 2x input for the 1-hour cache; fast mode doubles all.
PRICES = {
    "claude-fable-5-2": (8.0, 40.0, 0.20),
    "claude-mythos-5-2": (8.0, 40.0, 0.20),
    "claude-fable-5": (10.0, 50.0, 1.00),
    "claude-mythos-5": (10.0, 50.0, 1.00),
    "claude-opus-5-5": (4.0, 20.0, 0.20),
    "claude-opus-5": (5.0, 25.0, 0.50),
    "claude-opus-4": (5.0, 25.0, 0.50),
    "claude-sonnet-5-5": (2.0, 10.0, 0.10),
    "claude-sonnet-5": (2.0, 10.0, 0.20),
    "claude-sonnet-4": (3.0, 15.0, 0.30),
    "claude-haiku-5-5": (0.10, 0.50, 0.01),
    "claude-haiku-4-5": (1.0, 5.0, 0.10),
}


def price_of(model):
    best = max((p for p in PRICES if model.startswith(p)), key=len, default=None)
    return PRICES.get(best)


def cost(model, i, o, cw, cr, cw1h, fast):
    """What a reply would cost at standard API prices, in US$; 0 for a model with no known price."""
    price = price_of(model)
    if not price:
        return 0.0
    inp, out, read = price
    usd = (i * inp + (cw - cw1h) * inp * 1.25 + cw1h * inp * 2 + cr * read + o * out) / 1e6
    return usd * (2 if fast else 1)

base = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(os.path.expanduser("~"), ".claude")
root = os.path.join(base, "projects")
cache_path = os.path.join(base, "cache", "usage-card.json")


def load_cache():
    try:
        with open(cache_path, encoding="utf-8") as f:
            cache = json.load(f)
        if cache.get("v") == CACHE_VERSION:
            return cache
        if cache.get("v") in (1, 2, 3, 4):
            return migrate(cache)
    except (OSError, ValueError):
        pass
    return {"v": CACHE_VERSION, "files": {}}


def migrate(cache):
    """Version 1 kept no cache-write split or speed, versions 1 to 3 no conversation titles or the session a
    continued session carries on. Files still on
    disk are read again; for files Claude Code has since cleaned up, the history is kept, their cache writes
    are taken as the 1-hour cache, which Claude Code uses, and their conversations go untitled."""
    for path, entry in cache["files"].items():
        if os.path.exists(path):
            entry["stamp"] = None
        for reply in entry["r"].values():
            if len(reply) == 8:
                reply.extend([reply[6], 0])
    cache["v"] = CACHE_VERSION
    return cache


def epoch(ts):
    return int(dt.datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp())


def is_prompt(message):
    """A prompt the person typed, not a tool result handed back to the model."""
    content = message.get("content")
    if isinstance(content, str):
        return True
    if isinstance(content, list):
        kinds = {block.get("type") for block in content if isinstance(block, dict)}
        return "text" in kinds and "tool_result" not in kinds
    return False


def prompt_text(message):
    content = message.get("content")
    if isinstance(content, list):
        content = " ".join(b.get("text") or "" for b in content if isinstance(b, dict) and b.get("type") == "text")
    text = " ".join(str(content or "").split())
    # Slash commands, hook output and other wrapped text start with a tag, and a compacted conversation
    # resumes with a summary: neither is what the person wrote.
    if text.startswith("<") or text.startswith("This session is being continued"):
        return ""
    return text[:80]


def continued_from(session, lineage):
    """The session this one carries on, or None. A derived-from row lists the whole lineage, its ancestors'
    steps and the sessions each launched included; this session's own step is the last run of entries naming
    one parent, launches aside, and a step that cleared the context starts a conversation of its own."""
    steps = [s for s in lineage if s.get("via") != "launch" and s.get("id")]
    if not steps or steps[-1]["id"] == session:
        return None
    parent = steps[-1]["id"]
    ways = set()
    for step in reversed(steps):
        if step["id"] != parent:
            break
        ways.add(step.get("via"))
    return parent if ways & set(CONTINUES) and "clear" not in ways else None


def project_label(folder):
    """Claude Code names a project's folder after its path, separators turned to dashes: keep the readable end."""
    if "scratch-workspaces" in folder:
        return "No folder"
    for mark in ("-Projects-", "-Documents-", "-Desktop-"):
        if mark in folder:
            return folder.split(mark, 1)[1]
    return folder.split("--", 1)[-1] or folder


def parse(path):
    # replies: "<message id>|<request id>" -> [epoch, session, sidechain, model, in, out, cache write, cache read,
    #          of the cache write the 1-hour part, fast mode 0/1]
    # prompts: uuid -> [epoch, session, sidechain]
    # titles: session -> {"c": title the person gave, "a": title Claude Code gave, "f": first prompt, "d": project,
    #          "p": the session it carries on}
    replies, prompts, titles = {}, {}, {}
    project = os.path.relpath(path, root).split(os.sep)[0]
    with open(path, encoding="utf-8", errors="ignore") as f:
        for line in f:
            if ('"assistant"' not in line and '"user"' not in line and '-title"' not in line
                    and '"derived-from"' not in line):
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            ts, kind = row.get("timestamp"), row.get("type")
            message = row.get("message") or {}
            if kind in ("custom-title", "ai-title") and row.get("sessionId"):
                title = row.get("customTitle") if kind == "custom-title" else row.get("aiTitle")
                if title:
                    titles.setdefault(row["sessionId"], {"d": project})["c" if kind == "custom-title" else "a"] = title
                continue
            if kind == "derived-from" and row.get("sessionId"):
                parent = continued_from(row["sessionId"], row.get("sessions") or [])
                if parent:
                    titles.setdefault(row["sessionId"], {"d": project})["p"] = parent
                continue
            if not ts:
                continue
            session, side = row.get("sessionId") or "", 1 if row.get("isSidechain") else 0
            if kind == "assistant" and message.get("usage"):
                model = message.get("model") or "?"
                if model == "<synthetic>":
                    continue
                u = message["usage"]
                key = f'{message.get("id")}|{row.get("requestId")}'
                counts = [u.get("input_tokens") or 0, u.get("output_tokens") or 0,
                          u.get("cache_creation_input_tokens") or 0, u.get("cache_read_input_tokens") or 0,
                          (u.get("cache_creation") or {}).get("ephemeral_1h_input_tokens") or 0,
                          1 if u.get("speed") == "fast" else 0]
                held = replies.get(key)
                if held:
                    held[4:] = [max(a, b) for a, b in zip(held[4:], counts)]
                else:
                    replies[key] = [epoch(ts), session, side, model, *counts]
            elif kind == "user" and not row.get("isMeta") and row.get("uuid") and is_prompt(message):
                prompts[row["uuid"]] = [epoch(ts), session, side]
                if session and not side:
                    held = titles.setdefault(session, {"d": project})
                    if not held.get("f"):
                        held["f"] = prompt_text(message)
    return {"r": replies, "p": prompts, "t": titles}


def save_cache(cache_path, cache):
    """Writes the cache through a file of this run's own, then swaps it in. On Windows the swap fails while another
    process holds the cache open (another session's run reading it, a virus scan): it is tried again for about two
    seconds, then left for the next run, as the cache only saves work and this run's figures are printed anyway."""
    try:
        os.makedirs(os.path.dirname(cache_path), exist_ok=True)
        tmp = f"{cache_path}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(cache, f, separators=(",", ":"))
    except OSError:
        return
    for attempt in range(8):
        try:
            os.replace(tmp, cache_path)
            return
        except PermissionError:
            time.sleep(0.25 * (attempt + 1) / 2)
        except OSError:
            break
    try:
        os.remove(tmp)
    except OSError:
        pass


def main():
    cache = load_cache()
    files = cache["files"]
    changed = False
    for path in glob.glob(os.path.join(root, "**", "*.jsonl"), recursive=True):
        try:
            st = os.stat(path)
        except OSError:
            continue
        held = files.get(path)
        stamp = [st.st_size, int(st.st_mtime)]
        if held and held.get("stamp") == stamp:
            continue
        files[path] = {"stamp": stamp, **parse(path)}
        changed = True

    # Forked and resumed sessions copy earlier rows: merge by id so each counts once.
    replies, prompts, titles = {}, {}, {}
    for entry in files.values():
        replies.update(entry["r"])
        prompts.update(entry["p"])
        for session, found in entry.get("t", {}).items():
            held = titles.setdefault(session, {})
            for key, value in found.items():
                # A fork carries its parent's first prompt: keep the first one seen, and the latest titles.
                if value and (key in ("c", "a") or not held.get(key)):
                    held[key] = value

    def conversation_of(session):
        """The first session of the chain of continuations this one belongs to."""
        seen = set()
        while session in titles and titles[session].get("p") and session not in seen:
            seen.add(session)
            session = titles[session]["p"]
        return session

    conversation = {s: conversation_of(s) for s in titles}
    last_active = {}
    for row in list(replies.values()) + list(prompts.values()):
        last_active[row[1]] = max(last_active.get(row[1], 0), row[0])

    # Older sessions carry no lineage, but the app writes a conversation's title into every session of it: in
    # one project, a title the person gave names one conversation. Titles Claude Code made up can repeat.
    named_by = {}
    for session in sorted(titles, key=lambda s: last_active.get(s, 0)):
        found = titles[session]
        if found.get("c"):
            first = named_by.setdefault((found.get("d"), found["c"]), conversation[session])
            if first != conversation[session]:
                old = conversation[session]
                for s, c in conversation.items():
                    if c == old:
                        conversation[s] = first

    sessions, days = {}, {}

    def day_of(ts):
        local = dt.datetime.fromtimestamp(ts)
        key = local.strftime("%Y-%m-%d")
        day = days.get(key)
        if day is None:
            day = days[key] = {"m": 0, "i": 0, "o": 0, "cw": 0, "cr": 0, "c": 0.0, "h": [0] * 24, "hc": [0.0] * 24,
                               "md": {}, "s": set(), "sc": {}, "hm": {}, "hs": {}}
        return day, local.hour

    def index_of(session):
        """Sessions are counted by conversation: a continued session shares its first session's index."""
        return sessions.setdefault(conversation.get(session, session), len(sessions))

    def count_session(day, session, side):
        if session and not side:
            day["s"].add(index_of(session))

    def tally(day, session, usd, tokens):
        """Per conversation, subagents' work included: US$, tokens, messages."""
        if not session:
            return
        index = index_of(session)
        per = day["sc"].setdefault(index, [0.0, 0, 0])
        per[0] += usd
        per[1] += tokens
        per[2] += 1

    for ts, session, side, model, i, o, cw, cr, cw1h, fast in replies.values():
        day, hour = day_of(ts)
        usd = cost(model, i, o, cw, cr, cw1h, fast)
        day["m"] += 1
        day["h"][hour] += 1
        day["i"] += i
        day["o"] += o
        day["cw"] += cw
        day["cr"] += cr
        day["c"] += usd
        day["hc"][hour] += usd
        # Per hour, by model and by conversation: {model or index: {hour: US$}}, the hours that cost something.
        if usd > 0:
            by_model = day["hm"].setdefault(model, {})
            by_model[hour] = by_model.get(hour, 0.0) + usd
            if session:
                by_talk = day["hs"].setdefault(index_of(session), {})
                by_talk[hour] = by_talk.get(hour, 0.0) + usd
        # Per model: input, output, cache write, cache read, US$.
        per = day["md"].setdefault(model, [0, 0, 0, 0, 0.0])
        for n, v in enumerate((i, o, cw, cr, usd)):
            per[n] += v
        count_session(day, session, side)
        tally(day, session, usd, i + o + cw)

    for ts, session, side in prompts.values():
        day, hour = day_of(ts)
        day["m"] += 1
        day["h"][hour] += 1
        count_session(day, session, side)
        tally(day, session, 0.0, 0)

    for day in days.values():
        day["s"] = sorted(day["s"])
        day["c"] = round(day["c"], 4)
        day["hc"] = [round(v, 4) for v in day["hc"]]
        for per in day["md"].values():
            per[4] = round(per[4], 4)
        for per in day["sc"].values():
            per[0] = round(per[0], 4)
        for split in (day["hm"], day["hs"]):
            for owner, hours in split.items():
                split[owner] = {h: round(v, 4) for h, v in hours.items()}

    # By conversation index: title, then the project folder it ran in. The title is the one its latest session
    # carries, as the app shows it; the first prompt is the first session's.
    members = {}
    for session, first in conversation.items():
        members.setdefault(first, []).append(session)
    named = [None] * len(sessions)
    for first, index in sessions.items():
        chain = sorted(members.get(first, [first]), key=lambda s: last_active.get(s, 0), reverse=True)
        found = [titles.get(s, {}) for s in chain]
        title = (next((t["c"] for t in found if t.get("c")), None) or next((t["a"] for t in found if t.get("a")), None)
                 or titles.get(first, {}).get("f") or next((t["f"] for t in found if t.get("f")), ""))
        named[index] = [title, project_label(titles.get(first, {}).get("d") or found[0].get("d") or "")]

    if changed:
        save_cache(cache_path, cache)

    out = {
        "generatedAt": int(dt.datetime.now().timestamp() * 1000),
        "today": dt.date.today().isoformat(),
        "files": len(files),
        "days": days,
        "sessions": named,
    }
    sys.stdout.write(json.dumps(out, separators=(",", ":")))


if __name__ == "__main__":
    main()
