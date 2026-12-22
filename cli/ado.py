#!/usr/bin/env python3
"""ado - token-thin Azure DevOps CLI for agents (chinggis-systems).

Prints one compact line per item instead of the full JSON the azure-devops MCP returns,
and enforces the team's work item policy (skill `azure-devops-workitems`) on every write.
Auth: PAT in ORCA_AZURE_DEVOPS_TOKEN (ADO_MCP_AUTH_TOKEN, the MCP's name, also works). Stdlib only.

Reads : my, wi, kids, find, wiql, comments, sprint, check, today, pr list, pr show
Writes: create, set, link, comment, rollup, support, pr-create, pr-autocomplete   (all take --dry-run)
Run `ado <command> -h` for options. Exit codes: 0 ok, 1 ADO/API error, 2 refused by policy.
"""
import argparse
import base64
import datetime
import html
import json
import os
import re
import sys
import unicodedata
import urllib.error
import urllib.parse
import urllib.request

ORG = os.environ.get("ADO_ORG", "chinggis-systems")
BASE = f"https://dev.azure.com/{ORG}"
API = "api-version=7.1"

F = {  # field aliases -> reference names
    "title": "System.Title", "state": "System.State", "assign": "System.AssignedTo",
    "area": "System.AreaPath", "iter": "System.IterationPath", "tags": "System.Tags",
    "desc": "System.Description", "sp": "Microsoft.VSTS.Scheduling.StoryPoints",
    "effort": "Microsoft.VSTS.Scheduling.Effort", "estimate": "Microsoft.VSTS.Scheduling.OriginalEstimate",
    "remaining": "Microsoft.VSTS.Scheduling.RemainingWork", "completed": "Microsoft.VSTS.Scheduling.CompletedWork",
    "activity": "Microsoft.VSTS.Common.Activity", "priority": "Microsoft.VSTS.Common.Priority",
    "severity": "Microsoft.VSTS.Common.Severity", "ac": "Microsoft.VSTS.Common.AcceptanceCriteria",
    "valuearea": "Microsoft.VSTS.Common.ValueArea", "build": "Microsoft.VSTS.Build.IntegrationBuild",
    "foundin": "Microsoft.VSTS.Build.FoundIn", "repro": "Microsoft.VSTS.TCM.ReproSteps",
    "sysinfo": "Microsoft.VSTS.TCM.SystemInfo", "token": "Custom.Token",
}
HTML_FIELDS = {F["desc"], F["ac"], F["repro"], F["sysinfo"]}
SP_ALLOWED = {0.5, 1, 2, 3, 5, 8}
PREFIXES = r"(arch|api|bg|ux|dsg|ui|db|conf|di|data|ut|sit|uat|seo|q|[a-z]+-mock)"
BAD_ACTIVITY = "ямар нь мэдэгдэхгүй"
DONE_STATES = ("Resolved", "Closed", "Removed")
LIST_FIELDS = ["System.Id", "System.WorkItemType", "System.State", "System.Title", "System.TeamProject", F["priority"],
               F["sp"], F["remaining"], "System.AssignedTo"]
SHORT_TYPE = {"User Story": "Story", "Feature": "Feature", "Epic": "Epic", "Task": "Task", "Bug": "Bug"}
KIDS = "System.LinkTypes.Hierarchy-Forward"
CODING = ("Frontend кодчилол", "Backend кодчилол")
# wiki version control: a branch name describes the content; these words are banned as whole words
BRANCH_BAD = re.compile(r"(^|[-._])(bug|change|bugfix|засвар|өөрчлөлт|алдаа)([-._]|$)")
# Agent guideline §2: comments, commits, PR titles and descriptions are in English
CYRILLIC = re.compile(r"[\u0400-\u04FF]")
COMMIT_TYPES = ("deps", "docs", "feat", "fix", "refactor", "test")  # Agent guideline §10, standard §6.3
LINKS = {"parent": "System.LinkTypes.Hierarchy-Reverse", "related": "System.LinkTypes.Related",
         "predecessor": "System.LinkTypes.Dependency-Reverse", "successor": "System.LinkTypes.Dependency-Forward"}


class Refused(Exception):
    pass


class ApiError(Exception):
    pass


# ---------------------------------------------------------------- http
def _user_env(name):
    """Windows: a user variable set after the parent process started (e.g. Orca) is only in the registry."""
    if os.name != "nt":
        return None
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as k:
            return winreg.QueryValueEx(k, name)[0] or None
    except OSError:
        return None


# First match wins. ORCA_AZURE_DEVOPS_TOKEN is the name the team uses; the others are the MCP's and az's.
TOKEN_VARS = ("ORCA_AZURE_DEVOPS_TOKEN", "ADO_MCP_AUTH_TOKEN", "AZURE_DEVOPS_EXT_PAT")


def _auth():
    tok = next((v for n in TOKEN_VARS for v in (os.environ.get(n), _user_env(n)) if v), None)
    if not tok:
        raise ApiError("no PAT: set ORCA_AZURE_DEVOPS_TOKEN")
    return "Basic " + base64.b64encode((":" + tok).encode()).decode()


def call(method, url, body=None, ctype="application/json"):
    if not url.startswith("http"):
        url = BASE + url
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={"Authorization": _auth(), "Content-Type": ctype, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            raw = r.read()
            try:
                return json.loads(raw) if raw else {}
            except ValueError:
                # A rejected PAT gets an HTML sign-in page (203), not a 401.
                raise ApiError("PAT rejected: check ORCA_AZURE_DEVOPS_TOKEN (expired, wrong org or missing scopes)")
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read()).get("message", "")
        except Exception:
            msg = ""
        raise ApiError(f"HTTP {e.code}: {msg or e.reason}")
    except urllib.error.URLError as e:
        raise ApiError(f"network: {e.reason}")


q = lambda s: urllib.parse.quote(str(s), safe="")


def get_items(ids, fields=None, expand=None):
    out = []
    ids = list(ids)
    for i in range(0, len(ids), 200):
        part = ",".join(map(str, ids[i:i + 200]))
        u = f"/_apis/wit/workitems?ids={part}&{API}&errorPolicy=omit"
        if fields:
            u += "&fields=" + ",".join(fields)
        if expand:
            u += "&$expand=" + expand
        out += [x for x in call("GET", u).get("value", []) if x]
    return out


def get_item(i, relations=False):
    return call("GET", f"/_apis/wit/workitems/{int(i)}?{API}" + ("&$expand=relations" if relations else ""))


def wiql(query, project=None, top=50):
    u = (f"/{q(project)}" if project else "") + f"/_apis/wit/wiql?{API}&$top={top}"
    res = call("POST", u, {"query": query})
    if "workItems" in res:
        return [w["id"] for w in res["workItems"]]
    return [r["target"]["id"] for r in res.get("workItemRelations", []) if r.get("target")]


_ME = {}


def me():
    if not _ME:
        d = call("GET", f"https://vssps.dev.azure.com/{ORG}/_apis/connectionData")["authenticatedUser"]
        acct = (d.get("properties") or {}).get("Account", {}).get("$value")
        _ME.update(id=d.get("id"), name=d.get("providerDisplayName"), email=acct)
    return _ME


# ---------------------------------------------------------------- formatting
def text(v, limit=None):
    if v is None:
        return ""
    if isinstance(v, dict):
        return v.get("displayName") or v.get("uniqueName") or ""
    s = str(v)
    s = re.sub(r"(?i)<br\s*/?>|</(p|div|li|h\d)>", "\n", s)
    s = re.sub(r"<[^>]+>", "", s)
    s = html.unescape(s).replace("\xa0", " ")
    s = re.sub(r"[ \t]+", " ", s)
    s = re.sub(r"\n\s*\n+", "\n", s).strip()
    if limit and len(s) > limit:
        s = s[:limit].rstrip() + f" …(+{len(s) - limit})"
    return s


def num(v):
    if v in (None, ""):
        return ""
    v = float(v)
    return str(int(v)) if v.is_integer() else str(v)


def row(it):
    f = it["fields"]
    t = SHORT_TYPE.get(f.get("System.WorkItemType"), f.get("System.WorkItemType"))
    extra = ""
    if f.get(F["sp"]) not in (None, ""):
        extra = f" {num(f[F['sp']])}sp"
    elif f.get(F["remaining"]) not in (None, ""):
        extra = f" {num(f[F['remaining']])}h"
    if f.get(F["priority"]) not in (None, ""):
        extra += f" P{f[F['priority']]}"
    who = text(f.get("System.AssignedTo"))
    who = f" @{who.split()[0]}" if who else ""
    return f"#{it['id']} {t} {f.get('System.State')}{extra} [{f.get('System.TeamProject')}]{who} {f.get('System.Title')}"


def print_rows(ids, empty="(none)"):
    if not ids:
        print(empty)
        return
    items = {x["id"]: x for x in get_items(ids, LIST_FIELDS)}
    for i in ids:
        if i in items:
            print(row(items[i]))


def rel_ids(item, rel):
    return [int(r["url"].rsplit("/", 1)[-1]) for r in item.get("relations") or [] if r["rel"] == rel]


def is_tmp(title):
    """A personal 'tmp - <name>' story is a standing bucket for unplanned work, never resolved as done."""
    return (title or "").startswith("tmp - ")


def has_pr(item):
    return any(r["rel"] == "ArtifactLink" and "PullRequestId" in r["url"] for r in item.get("relations") or [])


def story_kids(story_ids, done=()):
    """{story id: {"tasks": n live Tasks, "open": [ids of live children not done], "token": sum of Task tokens}}.
    Removed children are ignored; ids in `done` count as done (an unsaved resolve)."""
    stories = get_items(story_ids, expand="relations") if story_ids else []
    kid_of = {s["id"]: rel_ids(s, KIDS) for s in stories}
    allk = sorted({k for v in kid_of.values() for k in v})
    st = {k["id"]: k["fields"] for k in get_items(allk, ["System.WorkItemType", "System.State", F["token"]])} if allk else {}
    out = {}
    for sid, ks in kid_of.items():
        live = [k for k in ks if k in st and st[k]["System.State"] != "Removed"]
        tasks = [k for k in live if st[k]["System.WorkItemType"] == "Task"]
        out[sid] = {"tasks": len(tasks), "token": sum(int(st[k].get(F["token"]) or 0) for k in tasks),
                    "open": [k for k in live if st[k]["System.State"] not in DONE_STATES and k not in done]}
    return out, stories


# ---------------------------------------------------------------- policy
def check_title(wtype, title, parent=None):
    """Raise Refused if the title breaks §3 of the standard. Returns warnings."""
    warns = []
    p = []
    if title != title.strip() or "  " in title:
        p.append("extra spaces")
    if title != title.lower():
        p.append("must be all lowercase")
    bad = sorted(set(re.findall(r"[,()\[\]{}/\\\"'`“”«»‘’→←⇒]", title)))
    if bad:
        p.append("forbidden characters " + " ".join(bad))
    if any(unicodedata.category(c) == "So" for c in title):
        p.append("no emoji or symbols")
    if re.search(r"(\S-\s|\s-\S|--)", title.replace(" - ", " | ")):
        p.append("the only separator is ' - ' (space-hyphen-space)")
    if re.match(r"^(feat|fix|docs|refactor|test|deps|chore|build|ci)(\(.*\))?!?:", title):
        p.append("not a commit message")
    m = re.match(rf"^{PREFIXES}: ", title)
    body = title[m.end():] if m else title
    if wtype == "User Story":
        if not m:
            p.append("story needs exactly one prefix: '<prefix>: <feature title>' (arch api bg ux dsg ui db conf di data ut sit uat seo q *-mock)")
        if parent and not body.startswith(parent):
            p.append(f"story title must contain the feature title: '{m.group(1) if m else '<prefix>'}: {parent}…'")
    elif wtype in ("Task", "Bug"):
        if re.match(r"^[a-z][a-z-]*: ", title):
            p.append(f"{wtype.lower()} titles have no prefix")
        if wtype == "Task" and parent and not title.startswith(parent):
            p.append(f"task title = '<story title without prefix> - <step>': start with '{parent}'")
    elif wtype == "Feature" and parent and not title.startswith(parent + " - "):
        p.append(f"feature title starts with the parent title: '{parent} - <verb>'")
    if ":" in body:
        p.append("no colon except right after the story prefix")
    if p:
        raise Refused(f"title '{title}': " + "; ".join(p))
    if not re.search(r"[а-яөүё]", title):
        warns.append("title has no Mongolian words; English only for glossary terms and product names")
    return warns


def strip_prefix(story_title):
    return re.sub(rf"^{PREFIXES}: ", "", story_title)


def check_version(label, v):
    if re.fullmatch(r"[0-9a-f]{7,40}", v):
        raise Refused(f"{label} must be a release version like 3.48.2144, not a commit hash")
    if not re.fullmatch(r"v?\d+(\.\d+){1,3}([-+][\w.]+)?", v):
        raise Refused(f"{label} must be a real release version like 3.48.2144 (no placeholders)")


def check_sp(v):
    try:
        x = float(v)
    except ValueError:
        raise Refused(f"SP '{v}' is not a number")
    if x not in SP_ALLOWED:
        raise Refused(f"SP must be one of 0.5 1 2 3 5 8 (got {v}; default 4 is invalid; >8 split the story)")
    return x


_ACT = {}


def check_activity(project, v):
    if v.strip() == BAD_ACTIVITY:
        raise Refused(f"activity '{BAD_ACTIVITY}' is not allowed")
    if project not in _ACT:
        flds = call("GET", f"/{q(project)}/_apis/wit/workitemtypes/Task/fields?{API}&$expand=allowedValues")["value"]
        _ACT[project] = next((x.get("allowedValues") for x in flds if x["referenceName"] == F["activity"]), None) or []
    if _ACT[project] and v not in _ACT[project]:
        ok = [a for a in _ACT[project] if a != BAD_ACTIVITY]
        raise Refused(f"activity '{v}' not in the {project} picklist: " + " | ".join(ok))


_ITERS = {}


def iteration_dates(project):
    """{'<project>\\<sprint>': (start, finish)} for every dated iteration node, cached per run."""
    if project not in _ITERS:
        root = call("GET", f"/{q(project)}/_apis/wit/classificationnodes/Iterations?$depth=8&{API}")
        out = {}

        def walk(n):
            a = n.get("attributes") or {}
            if a.get("startDate") and a.get("finishDate"):
                out[re.sub(r"^\\([^\\]+)\\Iteration", r"\1", n["path"])] = (a["startDate"][:10], a["finishDate"][:10])
            for c in n.get("children") or []:
                walk(c)

        walk(root)
        _ITERS[project] = out
    return _ITERS[project]


def iteration_state(project, path):
    """'past' | 'current' | 'future' | None (undated or unknown)."""
    d = iteration_dates(project).get(path or "")
    if not d:
        return None
    today = datetime.date.today().isoformat()
    return "past" if d[1] < today else "future" if d[0] > today else "current"


def current_iteration(project, area=None):
    today = datetime.date.today().isoformat()
    paths = sorted(p for p, (s, f) in iteration_dates(project).items() if s <= today <= f)
    if len(paths) == 1:
        return paths[0]
    if area:  # several overlapping sprints: ask the team named after the area's last segment
        team = area.split("\\")[-1]
        try:
            cur = call("GET", f"/{q(project)}/{q(team)}/_apis/work/teamsettings/iterations?$timeframe=current&{API}")["value"]
            if len(cur) == 1:
                return cur[0]["path"]
        except ApiError:
            pass
    raise Refused(f"cannot tell the current sprint of {project} ({len(paths)} candidates: {', '.join(paths) or 'none'}); pass --iter <path>")


def my_active_stories():
    """v0.6.0 §5: Active tasks are unlimited (one branch/PR each); 1-3 Active stories per person."""
    return len(wiql("SELECT [System.Id] FROM WorkItems WHERE [System.AssignedTo] = @Me AND [System.State] = 'Active' "
                    "AND [System.WorkItemType] = 'User Story'", top=200))


def hours_check(item_id, hours, warns, day=None):
    """v0.6.0 §4.5: overlapping Active tasks split their hours; one day's Completed Work sums to <= 10 h.
    `day` (yyyy-mm-dd) checks the day an already-Resolved task was resolved on, instead of today."""
    try:
        if day:
            nxt = (datetime.date.fromisoformat(day) + datetime.timedelta(days=1)).isoformat()
            when = f"[Microsoft.VSTS.Common.ResolvedDate] >= '{day}' AND [Microsoft.VSTS.Common.ResolvedDate] < '{nxt}'"
        else:
            when = "[Microsoft.VSTS.Common.ResolvedDate] >= @Today"
        today = wiql("SELECT [System.Id] FROM WorkItems WHERE [System.AssignedTo] = @Me AND [System.WorkItemType] IN "
                     f"('Task','Bug') AND {when} AND [System.Id] <> {int(item_id)}", top=200)
        done = sum(float(i["fields"].get(F["completed"]) or 0) for i in get_items(today, [F["completed"]])) if today else 0.0
        if done + float(hours) > 10:
            warns.append(f"{day or 'today'}'s Completed Work would be {num(done + float(hours))} h (> 10): split the overlapping "
                         "hours between the tasks that were Active together; never count one hour twice")
        if day:
            return
        act = wiql("SELECT [System.Id] FROM WorkItems WHERE [System.AssignedTo] = @Me AND [System.State] = 'Active' AND "
                   f"[System.WorkItemType] IN ('Task','Bug') AND [System.Id] <> {int(item_id)}", top=50)
        if act:
            warns.append("also Active now: " + " ".join(f"#{i}" for i in act) +
                         ". If they ran in the same window, split the overlap between them (equal by default)")
    except ApiError:
        pass


def token_rollup(item_id, dry, overrides=None):
    """v0.6.0 §4.4: story Token = sum of its tasks, feature = sum of stories, epic = sum of features (Removed excluded).
    Always recomputed from the children, never added to the stored value. Bugs are not counted yet."""
    overrides = dict(overrides or {})
    count = {"User Story": ("Task",), "Feature": ("User Story", "Feature"), "Epic": ("Feature",)}
    cur = get_item(item_id, relations=True)
    out = []
    while True:
        par = rel_ids(cur, LINKS["parent"])
        if not par:
            break
        cur = get_item(par[0], relations=True)
        pf = cur["fields"]
        ptype = pf["System.WorkItemType"]
        if ptype not in count:
            break
        kids = get_items(rel_ids(cur, "System.LinkTypes.Hierarchy-Forward"),
                         ["System.WorkItemType", "System.State", F["token"]])
        total = sum(int(overrides.get(k["id"], k["fields"].get(F["token"]) or 0)) for k in kids
                    if k["fields"]["System.State"] != "Removed" and k["fields"]["System.WorkItemType"] in count[ptype])
        old = pf.get(F["token"])
        if old in (None, "") or int(old) != total:
            save(cur["id"], patch_ops({F["token"]: total}), dry)
        overrides[cur["id"]] = total
        out.append(f"{SHORT_TYPE.get(ptype, ptype)} #{cur['id']} {old if old not in (None, '') else '-'} -> {total}")
    if out:
        print(("dry-run " if dry else "") + "token rollup: " + "; ".join(out))


def html_val(v):
    return v if re.search(r"<\w+[^>]*>", v) else html.escape(v).replace("\n", "<br>")


SECRET_RE = re.compile(r"(?i)(password|passwd|нууц үг|secret|api[_-]?key)\s*[:=]\s*\S{4,}|token\s*[:=]\s*(?!\d[\d,.]*(\s|$))\S{4,}|AKIA[0-9A-Z]{16}|eyJ[\w-]{20,}\.[\w-]{10,}")


def check_secret(label, v):
    if SECRET_RE.search(v):
        raise Refused(f"{label} looks like it contains a secret; never put secrets in work items")


# ---------------------------------------------------------------- writes (shared)
def patch_ops(fields):
    return [{"op": "add", "path": f"/fields/{k}", "value": v} for k, v in fields.items()]


def save(item_id, ops, dry, project=None, wtype=None):
    ct = "application/json-patch+json"
    vo = "&validateOnly=true" if dry else ""
    if item_id:
        res = call("PATCH", f"/_apis/wit/workitems/{item_id}?{API}{vo}", ops, ct)
    else:
        res = call("POST", f"/{q(project)}/_apis/wit/workitems/${q(wtype)}?{API}{vo}", ops, ct)
    return res


def add_comment(project, item_id, txt):
    check_secret("comment", txt)
    call("POST", f"/{q(project)}/_apis/wit/workItems/{item_id}/comments?api-version=7.1-preview.4", {"text": html_val(txt)})


def ok_line(res, dry, note=""):
    f = res.get("fields", {})
    tag = "dry-run ok (validated by ADO, nothing saved)" if dry else "ok"
    rid = f"#{res['id']} " if res.get("id") else ""
    t = SHORT_TYPE.get(f.get("System.WorkItemType"), f.get("System.WorkItemType", ""))
    print(f"{tag} {rid}{t} {f.get('System.State', '')} \"{f.get('System.Title', '')}\"{note}".replace("  ", " "))


def warn(msgs):
    for m in msgs:
        print("warn: " + m)


# ---------------------------------------------------------------- json (for the Orca ADO Board plugin)
def item_json(it, full=False):
    f = it["fields"]
    tags = [t.strip() for t in (f.get("System.Tags") or "").split(";") if t.strip()]
    d = {"id": it["id"], "type": f.get("System.WorkItemType"), "state": f.get("System.State"),
         "title": f.get("System.Title"), "project": f.get("System.TeamProject"),
         "sp": f.get(F["sp"]), "remaining": f.get(F["remaining"]), "estimate": f.get(F["estimate"]),
         "completed": f.get(F["completed"]), "priority": f.get(F["priority"]), "tags": tags,
         "repo": next((t[5:] for t in tags if t.startswith("repo:")), None),
         "changed": f.get("System.ChangedDate"), "iteration": f.get("System.IterationPath"),
         "url": f"{BASE}/{q(f.get('System.TeamProject'))}/_workitems/edit/{it['id']}"}
    par = rel_ids(it, LINKS["parent"]) if it.get("relations") is not None else []
    d["parentId"] = par[0] if par else f.get("System.Parent")
    if full:
        try:
            d["iterationState"] = iteration_state(d["project"], f.get("System.IterationPath"))
            d["currentIteration"] = current_iteration(d["project"], f.get("System.AreaPath"))
        except (Refused, ApiError):
            d.setdefault("iterationState", None)
            d["currentIteration"] = None
        d.update(area=f.get("System.AreaPath"), iteration=f.get("System.IterationPath"),
                 activity=f.get(F["activity"]), estimate=f.get(F["estimate"]), completed=f.get(F["completed"]),
                 token=f.get(F["token"]),
                 build=f.get(F["build"]), desc=text(f.get(F["desc"]), 3000), ac=text(f.get(F["ac"]), 2000),
                 repro=text(f.get(F["repro"]), 2000))
        if d["type"] == "User Story":
            kids = get_items(rel_ids(it, KIDS), ["System.WorkItemType", "System.State"]) if rel_ids(it, KIDS) else []
            live = [k["fields"] for k in kids if k["fields"]["System.State"] != "Removed"]
            d["taskCount"] = sum(1 for k in live if k["System.WorkItemType"] == "Task")
            d["openTasks"] = sum(1 for k in live if k["System.State"] not in DONE_STATES)
        if d["parentId"]:
            p = get_items([d["parentId"]], ["System.WorkItemType", "System.Title", "System.State", F["sp"]])
            if p:
                pf = p[0]["fields"]
                d["parent"] = {"id": d["parentId"], "type": pf["System.WorkItemType"], "title": pf["System.Title"],
                               "state": pf["System.State"], "sp": pf.get(F["sp"])}
    return d


def dump(obj):
    print(json.dumps(obj, ensure_ascii=False))


# ---------------------------------------------------------------- commands: read
def cmd_my(a):
    open_ = "[System.State] IN ('New','Active','Waiting')"
    if a.all:
        states = ""
    elif a.resolved_days:
        states = (f"AND ({open_} OR ([System.State] = 'Resolved' AND [System.ChangedDate] >= @Today - {int(a.resolved_days)})) ")
    else:
        states = f"AND {open_} "
    proj = f"AND [System.TeamProject] = '{a.project}' " if a.project else ""
    types = "" if a.all_types else "AND [System.WorkItemType] IN ('Task','Bug','User Story') "
    ids = wiql(f"SELECT [System.Id] FROM WorkItems WHERE [System.AssignedTo] = @Me {states}{proj}{types}"
               "ORDER BY [System.State], [Microsoft.VSTS.Common.Priority], [System.ChangedDate] DESC", top=a.n)
    if a.json:
        items = {x["id"]: x for x in get_items(ids, LIST_FIELDS + [F["estimate"], F["completed"], "System.Tags", "System.ChangedDate", "System.Parent",
                                                                 "System.IterationPath", "System.AreaPath"])}
        out = [item_json(items[i]) for i in ids if i in items]
        # Task/Bug priority is a fixed default (6); the story's priority is what orders the work.
        pids = sorted({d["parentId"] for d in out if d.get("parentId")})
        pfl = ["System.Id", "System.Title", "System.WorkItemType", "System.Parent", F["priority"]]
        parents = {p["id"]: p["fields"] for p in get_items(pids, pfl)} if pids else {}
        # §1.12: the highest-priority feature goes first, so a task also needs its story's feature.
        gids = sorted({pf["System.Parent"] for pf in parents.values()
                       if pf.get("System.WorkItemType") == "User Story" and pf.get("System.Parent")})
        grand = {p["id"]: p["fields"] for p in get_items(gids, pfl)} if gids else {}
        sids = [d["id"] for d in out if d["type"] == "User Story" and d["state"] in ("New", "Active", "Waiting")]
        kids = story_kids(sids)[0] if sids else {}
        cur = {}
        for d in out:
            pf = parents.get(d.get("parentId")) or {}
            d["parentPriority"] = pf.get(F["priority"])
            d["parentTitle"] = pf.get("System.Title")
            feat = pf if d["type"] == "User Story" else grand.get(pf.get("System.Parent")) or {}
            if feat.get("System.WorkItemType") == "Feature":
                d["featurePriority"], d["featureTitle"] = feat.get(F["priority"]), feat.get("System.Title")
            if d["id"] in kids:  # §6.6: all tasks done -> the story is resolved by hand
                d["openTasks"] = len(kids[d["id"]]["open"])
                d["readyToResolve"] = kids[d["id"]]["tasks"] > 0 and not kids[d["id"]]["open"] and not is_tmp(d["title"])
            area = items[d["id"]]["fields"].get("System.AreaPath")
            key = d["project"]  # one sprint per project; the area only breaks a tie
            if key not in cur:
                try:
                    cur[key] = current_iteration(d["project"], area)
                except (Refused, ApiError):
                    cur[key] = None
            d["currentIteration"] = cur[key]
            try:
                d["iterationState"] = iteration_state(d["project"], d.get("iteration"))
            except ApiError:
                d["iterationState"] = None
        dump(out)
        return
    print_rows(ids)


def cmd_wi(a):
    if a.json:
        dump([item_json(get_item(w, relations=True), full=True) for w in a.ids])
        return
    for wid in a.ids:
        it = get_item(wid, relations=True)
        f = it["fields"]
        print(row(it))
        bits = [f"area {f.get('System.AreaPath')}", f"iter {f.get('System.IterationPath')}"]
        for k in ("activity", "estimate", "remaining", "completed", "effort", "token", "priority", "severity", "build", "foundin"):
            if f.get(F[k]) not in (None, ""):
                bits.append(f"{k} {num(f[F[k]]) if isinstance(f[F[k]], (int, float)) else f[F[k]]}")
        if f.get("System.Tags"):
            bits.append(f"tags {f['System.Tags']}")
        print("  " + " | ".join(bits))
        par, kids = rel_ids(it, LINKS["parent"]), rel_ids(it, "System.LinkTypes.Hierarchy-Forward")
        others = [(r["attributes"].get("name"), r["url"]) for r in it.get("relations") or []
                  if r["rel"] not in (LINKS["parent"], "System.LinkTypes.Hierarchy-Forward")]
        if par:
            p = get_items(par, LIST_FIELDS)
            print("  parent " + (row(p[0]) if p else f"#{par[0]}"))
        if kids:
            ks = get_items(kids, ["System.State"])
            open_ = sum(1 for k in ks if k["fields"]["System.State"] not in DONE_STATES)
            print(f"  children {len(kids)} ({open_} open): " + " ".join(f"#{k}" for k in kids[:30]))
        if others:
            groups = {}
            for name, url in others:
                m = re.search(r"workItems/(\d+)$", url, re.I)
                pr = re.search(r"PullRequestId/.*%2F(\d+)$", url, re.I)
                ref = f"#{m.group(1)}" if m else f"!{pr.group(1)}" if pr else None
                g = groups.setdefault(name, [])
                if ref and ref not in g:
                    g.append(ref)
                elif not ref:
                    g.append(None)
            lk = [f"{n} {' '.join(r for r in refs if r)}".strip() if any(refs) else f"{n} x{len(refs)}"
                  for n, refs in groups.items()]
            print("  links " + "; ".join(lk))
        lim = None if a.full else 400
        for k in ("desc", "ac", "repro", "sysinfo"):
            v = text(f.get(F[k]), lim)
            if v:
                print(f"  {k}: " + v.replace("\n", "\n    "))
        if f.get("System.CommentCount"):
            print(f"  comments {f['System.CommentCount']} (ado comments {wid})")


def cmd_kids(a):
    it = get_item(a.id, relations=True)
    print_rows(rel_ids(it, "System.LinkTypes.Hierarchy-Forward"), "(no children)")


def cmd_find(a):
    cond = [f"[System.Title] CONTAINS '{a.text.replace(chr(39), chr(39) * 2)}'"]
    if a.project:
        cond.append(f"[System.TeamProject] = '{a.project}'")
    if a.type:
        cond.append(f"[System.WorkItemType] = '{a.type}'")
    if not a.all:
        cond.append("[System.State] <> 'Removed'")
    print_rows(wiql("SELECT [System.Id] FROM WorkItems WHERE " + " AND ".join(cond) + " ORDER BY [System.ChangedDate] DESC", top=a.n))


def cmd_wiql(a):
    print_rows(wiql(a.query, a.project, a.n))


def cmd_comments(a):
    it = get_item(a.id)
    proj = it["fields"]["System.TeamProject"]
    cs = call("GET", f"/{q(proj)}/_apis/wit/workItems/{a.id}/comments?$top={a.n}&order=desc&api-version=7.1-preview.4")
    for c in cs.get("comments", []):
        print(f"- {c['createdDate'][:10]} {text(c.get('createdBy'))}: {text(c.get('text'), None if a.full else 300)}")
    if not cs.get("comments"):
        print("(no comments)")


def cmd_sprint(a):
    print(current_iteration(a.project, a.area))


# ---------------------------------------------------------------- commands: write
def cmd_create(a):
    wtype = {"task": "Task", "bug": "Bug", "story": "User Story", "feature": "Feature", "epic": "Epic"}[a.type]
    if wtype == "Epic":
        raise Refused("agents never create Epics (PM/PO only)")
    if wtype == "Feature":
        raise Refused("the PO creates and defines Features; the agent never does. Post the proposal as a comment "
                      "on the epic or a nearby feature for the PO (ado comment <id> '...')")
    if wtype == "User Story":
        # v0.6.0 §1.4: the agent creates stories inside the feature's scope; outside it, comment to the PO instead.
        if a.priority is None:
            raise Refused("a story needs --priority 1-10 set now (never leave the ADO default 7 unchosen): the first yes of "
                          "1 prod down/money or data lost · 2 serious prod impact or deadline this week · 3 rule/deadline "
                          "this sprint or blocks other stories · 4 needed for the feature's sprint goal · 5 normal planned "
                          "work · 6 useful, can wait · 7-8 low-value improvement · 9-10 postponed/idea pool")
        if not re.fullmatch(r"10|[1-9]", str(a.priority)):
            raise Refused(f"--priority must be 1-10 (got {a.priority})")
        if not re.search(rf"\bP{a.priority}\s*:", a.sp_comment or ""):
            raise Refused(f"put the priority reason in --sp-comment, format 'SP 3: <driver count> -> 3. P{a.priority}: <reason>'")
    par = get_item(a.parent, relations=True)
    pf = par["fields"]
    ptype, project = pf["System.WorkItemType"], pf["System.TeamProject"]
    want = {"Task": ("User Story",), "Bug": ("User Story",), "User Story": ("Feature",), "Feature": ("Epic", "Feature")}[wtype]
    if ptype not in want:
        raise Refused(f"a {wtype} goes under a {' or '.join(want)}, but #{a.parent} is a {ptype}")
    if pf["System.State"] in ("Closed", "Removed"):
        raise Refused(f"parent #{a.parent} is {pf['System.State']}")
    if "\\tmp" in pf["System.Title"] or pf["System.Title"].startswith("tmp - "):
        print("warn: tmp stories are only for small unplanned work")
    ptitle = strip_prefix(pf["System.Title"]) if wtype in ("Task", "User Story") and ptype == "User Story" else pf["System.Title"]
    warns = check_title(wtype, a.title, ptitle if wtype != "Bug" else None)

    fields = {F["title"]: a.title, F["area"]: a.area or pf["System.AreaPath"]}
    fields[F["iter"]] = a.iter or current_iteration(project, fields[F["area"]])
    comments = []
    if wtype in ("Feature", "User Story"):
        dup = wiql(f"SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '{project}' AND [System.Title] = "
                   f"'{a.title.replace(chr(39), chr(39) * 2)}' AND [System.State] <> 'Removed'", project)
        if dup:
            raise Refused(f"duplicate: #{dup[0]} already has this title; reuse or refine it")
    if wtype == "User Story":
        if a.sp is None or not a.sp_comment:
            raise Refused("a story needs --sp (0.5 1 2 3 5 8, from the SP estimation baseline) and --sp-comment with the driver count")
        fields[F["sp"]] = check_sp(a.sp)
        comments.append(a.sp_comment)
    if wtype in ("Task", "Bug"):
        if not a.activity:
            raise Refused("--activity is required (e.g. 'Frontend кодчилол', 'Backend кодчилол', 'Тохиргоо', 'Deploy хийх', 'Тестлэх', 'Support')")
        check_activity(project, a.activity)
        fields[F["activity"]] = a.activity
    if wtype == "Task":
        if not a.repo:
            raise Refused("--repo <repo-name> is required (task tag repo:<name>)")
        fields[F["tags"]] = f"repo:{a.repo}"
        if a.estimate is not None:
            if not a.from_engineer:
                raise Refused("Original Estimate is the engineer's own expected hours: propose a value, and pass --from-engineer "
                              "only after the engineer confirmed it")
            fields[F["estimate"]] = fields[F["remaining"]] = float(a.estimate)
        else:
            warns.append("no Original Estimate yet: propose the engineer's hours, and after they confirm: "
                         "`ado set <id> estimate=<h> remaining=<h> --from-engineer`")
    if wtype == "Bug":
        if not (a.repro and a.foundin and a.severity):
            raise Refused("a bug needs --repro (steps, observed vs expected), --foundin <release version> and --severity (1 - Critical|2 - High|3 - Medium|4 - Low)")
        check_version("Found in Build", a.foundin)
        fields.update({F["repro"]: html_val(a.repro), F["foundin"]: a.foundin, F["severity"]: a.severity,
                       F["priority"]: int(a.priority or 5)})
        if a.sysinfo:
            fields[F["sysinfo"]] = html_val(a.sysinfo)
        pa = pf.get("System.AssignedTo")
        fields[F["assign"]] = a.assign or (pa.get("uniqueName") if isinstance(pa, dict) else pa) or None
        bf = call("GET", f"/{q(project)}/_apis/wit/workitemtypes/Bug/fields?{API}&$expand=allowedValues")["value"]
        bc = next((x for x in bf if x["name"] == "Алдаатай кодчилсон"), None)
        if bc:
            opts = [v if isinstance(v, str) else v.get("displayName") for v in bc.get("allowedValues") or []]
            if not a.buggy_coder or (opts and a.buggy_coder not in opts):
                raise Refused("--buggy-coder is required ('Алдаатай кодчилсон': who wrote the buggy code, usually the parent "
                              "story's developer; check git blame if unsure). Values: " + " | ".join(opts))
            fields[bc["referenceName"]] = a.buggy_coder
    elif a.assign or wtype == "Task":
        fields[F["assign"]] = (me()["email"] if (a.assign or "me") == "me" else a.assign)
    if a.desc:
        check_secret("description", a.desc)
        fields[F["desc"]] = html_val(a.desc)
    if a.ac:
        fields[F["ac"]] = html_val(a.ac)
    if a.priority and wtype == "User Story":
        fields[F["priority"]] = int(a.priority)
    if wtype == "Task" and a.priority:
        warns.append("task priority stays the default 6; --priority ignored")
    fields = {k: v for k, v in fields.items() if v not in (None, "")}
    ops = patch_ops(fields) + [{"op": "add", "path": "/relations/-", "value": {
        "rel": LINKS["parent"], "url": f"{BASE}/_apis/wit/workItems/{a.parent}"}}]
    for c in comments:
        check_secret("comment", c)
    res = save(None, ops, a.dry_run, project, wtype)
    ok_line(res, a.dry_run, f" under #{a.parent} iter {fields[F['iter']].split(chr(92))[-1]}")
    if not a.dry_run:
        for c in comments:
            try:
                add_comment(project, res["id"], c)
            except ApiError as e:
                warns.append(f"item created but the comment failed ({e}): run ado comment {res['id']} '<the SP driver count>'")
    if wtype == "User Story" and not a.dry_run:
        warns.append(f"stories need >= 1 task; then roll up effort: ado rollup {a.parent} --up")
    warn(warns)


def parse_assignments(pairs):
    out = {}
    for p in pairs:
        if "=" not in p:
            raise Refused(f"expected key=value, got '{p}'. keys: {' '.join(sorted(F))} or a reference name")
        k, v = p.split("=", 1)
        out[k.strip()] = v
    return out


def cmd_set(a):
    kv = parse_assignments(a.pairs)
    it = get_item(a.id, relations=True)
    f = it["fields"]
    wtype, project, state = f["System.WorkItemType"], f["System.TeamProject"], f["System.State"]
    fields, warns, comments = {}, [], ([a.comment] if a.comment else [])
    for k, v in kv.items():
        ref = F.get(k, k if "." in k else None)
        if not ref:
            raise Refused(f"unknown key '{k}'. keys: {' '.join(sorted(F))} or a reference name like Microsoft.VSTS.Common.Priority")
        if ref == F["state"]:
            if v == "Closed":
                raise Refused("the engineer and agents only set Resolved; the PM decides Closed")
            if v == "Removed" and not a.comment:
                raise Refused("Removed needs --comment with the reason")
            if v == "Removed" and wtype == "User Story":
                fields[F["sp"]] = 0
                warns.append(f"SP set to 0: roll up the parent: ado rollup <feature-id>")
            if v == "Active" and wtype == "User Story":
                kids = rel_ids(it, "System.LinkTypes.Hierarchy-Forward")
                if not kids:
                    raise Refused("a story without tasks is never made Active: create its tasks first")
            if v == "Resolved" and wtype in ("Task", "Bug"):
                done = kv.get("completed") or f.get(F["completed"])
                if done in (None, ""):
                    raise Refused("Completed Work must be the engineer's real hours before Resolved: propose them (diff, session, "
                                  "overlapping Active tasks), and after the engineer confirms pass completed=<h> --from-engineer")
                fields[F["remaining"]] = 0
                act = kv.get("activity") or f.get(F["activity"])
                if (wtype == "Bug" or act in CODING) and not (kv.get("build") or f.get(F["build"])):
                    warns.append("no Integrated in Build: coding tasks need the release version (no pipeline -> comment to devops)")
                if act != "Support" and not has_pr(it):
                    warns.append("no PR linked: a task resolves through its merged PR. If the PR cannot merge today, put its "
                                 "link in a comment (§6.4.3); if the work spans days, resolve this part and create the next "
                                 "task (§6.3.6). Otherwise it shows in the 'PR гүй resolved' dashboard block")
                if wtype == "Task" and act != "Support" and kv.get("token") in (None, "") and f.get(F["token"]) in (None, ""):
                    warns.append("no Token: write the tokens all agents really spent on this task (ado set <id> token=<n>); "
                                 "never estimate it, ask if unknown")
                if wtype == "Task" and kv.get("completed"):
                    hours_check(a.id, kv["completed"], warns)
            if v == "Resolved" and wtype == "User Story":
                kids = rel_ids(it, "System.LinkTypes.Hierarchy-Forward")
                open_ = [k["id"] for k in get_items(kids, ["System.State"]) if k["fields"]["System.State"] not in DONE_STATES]
                if open_:
                    raise Refused("resolve the story only after all its tasks: still open " + " ".join(f"#{i}" for i in open_))
            if v == "Waiting" and not a.comment:
                raise Refused("Waiting needs --comment with the reason and @who you wait on")
        elif ref == F["title"]:
            ptitle = None
            par = rel_ids(it, LINKS["parent"])
            if par and wtype in ("Task", "User Story", "Feature"):
                pt = get_items(par, ["System.Title"])[0]["fields"]["System.Title"]
                ptitle = strip_prefix(pt) if wtype == "Task" else pt
            warns += check_title(wtype, v, ptitle)
        elif ref == F["sp"]:
            v = check_sp(v)
            if f.get(F["sp"]) not in (None, "") and float(f[F["sp"]]) != v and not a.comment:
                raise Refused("SP is fixed once set (changes only with a scope change): pass --comment with the reason and the driver count")
            if not a.comment and f.get(F["sp"]) in (None, ""):
                raise Refused("SP needs --comment with the driver count (SP estimation baseline)")
        elif ref == F["priority"]:
            if not a.comment:
                raise Refused("never change priority silently: pass --comment with the reason (or propose it in a comment instead)")
            v = int(v)
        elif ref in (F["estimate"], F["completed"]):
            if not a.from_engineer:
                raise Refused(f"{k} is the engineer's own hours: you may propose a value, but pass --from-engineer only after "
                              "the engineer confirmed it. Never convert from SP; agent-only time does not count")
            v = float(v)
        elif ref == F["token"]:
            if wtype in ("User Story", "Feature", "Epic"):
                raise Refused(f"a {wtype}'s Token is the sum of its children: set token= on the tasks, it rolls up by itself")
            if wtype == "Bug":
                warns.append("bug tokens are not counted yet (v0.6.0 §4.4); saved, but not rolled up")
            if not re.fullmatch(r"\d+", str(v)):
                raise Refused(f"token must be a whole number of tokens (got {v})")
            v = int(v)
        elif ref == F["remaining"] or ref == F["effort"]:
            v = float(v)
        elif ref in (F["build"], F["foundin"]):
            check_version(k, v)
        elif ref == F["activity"]:
            check_activity(project, v)
        elif ref == F["assign"] and v == "me":
            v = me()["email"]
        elif ref == F["iter"] and v == "current":
            v = current_iteration(project, f.get("System.AreaPath"))
        elif ref == F["tags"]:
            cur = [t.strip() for t in (f.get("System.Tags") or "").split(";") if t.strip()]
            for t in v.split(","):
                t = t.strip()
                if t.startswith("-"):
                    cur = [c for c in cur if c != t[1:]]
                elif t and t.lstrip("+") not in cur:
                    cur.append(t.lstrip("+"))
            v = "; ".join(cur)
        elif ref in HTML_FIELDS:
            check_secret(k, v)
            v = html_val(v)
        fields[ref] = v
    if not fields:
        raise Refused("nothing to set")
    if a.dry_run:
        for c in comments:
            check_secret("comment", c)
    else:  # comment first: a reason must never be missing for a change that was saved
        for c in comments:
            add_comment(project, a.id, c)
    res = save(a.id, patch_ops(fields), a.dry_run)
    ok_line(res, a.dry_run)
    if (wtype == "Task" and F["token"] in fields) or (kv.get("state") == "Removed" and wtype in ("Task", "User Story", "Feature")):
        token_rollup(a.id, a.dry_run, {a.id: 0 if kv.get("state") == "Removed" else fields.get(F["token"], f.get(F["token"]) or 0)})
    if kv.get("state") == "Resolved" and wtype in ("Task", "Bug"):
        story_ready_hint(it, a.id, warns)
    elif "completed" in kv and state in ("Resolved", "Closed") and wtype in ("Task", "Bug"):
        # hours filled in after a PR merge resolved the task: check the day it was resolved on
        res_at = f.get("Microsoft.VSTS.Common.ResolvedDate")
        hours_check(a.id, kv["completed"], warns, _local_day(res_at) if res_at else None)
    if kv.get("state") == "Active" and wtype == "User Story" and not a.dry_run:
        n = my_active_stories()
        if n > 3:
            warns.append(f"you now have {n} Active stories; keep 1-3 (Active tasks are unlimited)")
    if kv.get("sp") is not None:
        warns.append("SP changed: roll up the feature effort: ado rollup <feature-id>")
    warn(warns)


def story_ready_hint(it, item_id, warns):
    """Personal dashboard / §6.6: when the last task resolves, the engineer resolves the story by hand."""
    par = rel_ids(it, LINKS["parent"])
    if not par:
        return
    try:
        kids, stories = story_kids(par, done={item_id})
    except ApiError:
        return
    if not stories or stories[0]["fields"]["System.WorkItemType"] != "User Story":
        return
    sf, k = stories[0]["fields"], kids.get(par[0])
    if sf["System.State"] in DONE_STATES or not k or k["open"] or is_tmp(sf["System.Title"]):
        return
    ui = " A ui story also needs the PM/PO review on the test environment." if sf["System.Title"].startswith("ui: ") else ""
    warns.append(f"all tasks of story #{par[0]} are done. If all its acceptance criteria are met, resolve the story by "
                 f"hand: ado set {par[0]} state=Resolved (§6.6).{ui}")


def cmd_link(a):
    it = get_item(a.id, relations=True)
    f = it["fields"]
    ops, done = [], []
    for kind in ("parent", "related", "predecessor", "successor"):
        target = getattr(a, kind)
        if not target:
            continue
        tf = get_items([target], ["System.TeamProject", "System.WorkItemType", "System.Title"])
        if not tf:
            raise ApiError(f"#{target} not found")
        tf = tf[0]["fields"]
        if kind == "parent":
            if tf["System.TeamProject"] != f["System.TeamProject"]:
                raise Refused(f"parent must be in the same project ({f['System.TeamProject']}), #{target} is in {tf['System.TeamProject']}")
            want = {"Task": "User Story", "Bug": "User Story", "User Story": "Feature", "Feature": ("Epic", "Feature")}.get(f["System.WorkItemType"])
            if want and tf["System.WorkItemType"] not in (want if isinstance(want, tuple) else (want,)):
                raise Refused(f"a {f['System.WorkItemType']} goes under a {want}, #{target} is a {tf['System.WorkItemType']}")
            for idx, r in enumerate(it.get("relations") or []):
                if r["rel"] == LINKS["parent"]:
                    ops.append({"op": "remove", "path": f"/relations/{idx}"})
        val = {"rel": LINKS[kind], "url": f"{BASE}/_apis/wit/workItems/{target}"}
        if a.comment:
            val["attributes"] = {"comment": a.comment}
        ops.append({"op": "add", "path": "/relations/-", "value": val})
        done.append(f"{kind} #{target}")
    if not ops:
        raise Refused("pass --parent/--related/--predecessor/--successor <id>")
    res = save(a.id, ops, a.dry_run)
    print(("dry-run ok " if a.dry_run else "ok ") + f"#{a.id} " + ", ".join(done))


def cmd_comment(a):
    txt = a.text if a.text != "-" else sys.stdin.read()
    it = get_item(a.id)
    if a.dry_run:
        check_secret("comment", txt)
        print(f"dry-run ok #{a.id} comment {len(txt)} chars")
        return
    add_comment(it["fields"]["System.TeamProject"], a.id, txt)
    print(f"ok #{a.id} comment added")


def cmd_rollup(a, carried=None):
    """Effort = sum of child story SP + child feature effort (sub-features count). --up walks to the epic."""
    if getattr(a, "token", False):  # Token only: this item from its children, then every ancestor
        it = get_item(a.id, relations=True)
        wtype = it["fields"]["System.WorkItemType"]
        count = {"User Story": ("Task",), "Feature": ("User Story", "Feature"), "Epic": ("Feature",)}.get(wtype)
        if not count:
            raise Refused(f"--token rolls up a Story, Feature or Epic, #{a.id} is a {wtype}")
        kids = get_items(rel_ids(it, "System.LinkTypes.Hierarchy-Forward"), ["System.WorkItemType", "System.State", F["token"]])
        total = sum(int(k["fields"].get(F["token"]) or 0) for k in kids
                    if k["fields"]["System.State"] != "Removed" and k["fields"]["System.WorkItemType"] in count)
        old = it["fields"].get(F["token"])
        if old in (None, "") or int(old) != total:
            save(a.id, patch_ops({F["token"]: total}), a.dry_run)
        print(("dry-run " if a.dry_run else "") + f"token #{a.id} {SHORT_TYPE.get(wtype)} {old if old not in (None, '') else '-'} -> {total}")
        token_rollup(a.id, a.dry_run, {a.id: total})
        return
    carried = carried or {}
    it = get_item(a.id, relations=True)
    f = it["fields"]
    wtype = f["System.WorkItemType"]
    if wtype not in ("Feature", "Epic"):
        raise Refused(f"rollup works on a Feature or Epic, #{a.id} is a {wtype}")
    kids = get_items(rel_ids(it, "System.LinkTypes.Hierarchy-Forward"),
                     ["System.WorkItemType", "System.State", F["sp"], F["effort"]])
    total = 0.0
    for k in kids:
        kf = k["fields"]
        if kf["System.State"] == "Removed":
            continue
        if kf["System.WorkItemType"] == "User Story":
            total += float(kf.get(F["sp"]) or 0)
        elif kf["System.WorkItemType"] == "Feature":  # a dry-run carries the unsaved child total upward
            total += carried.get(k["id"], float(kf.get(F["effort"]) or 0))
    old = f.get(F["effort"])
    if old not in (None, "") and float(old) == total:
        print(f"ok #{a.id} {wtype} effort already {num(total)}")
    else:
        save(a.id, patch_ops({F["effort"]: total}), a.dry_run)
        print(("dry-run ok " if a.dry_run else "ok ") + f"#{a.id} {wtype} effort {num(old) or '-'} -> {num(total)}")
    if wtype == "Feature" and a.up:
        par = rel_ids(it, LINKS["parent"])
        if par:
            carried[a.id] = total
            a.id = par[0]
            cmd_rollup(a, carried)


# ---------------------------------------------------------------- personal dashboard
# Wiki "Personal dashboard" and standard §7: these blocks must stay empty. key -> (wiki block, plugin label, fix)
BLOCKS = {
    "closed-unresolved": ("resolve хийх", "Closed without Resolved", "set it Resolved: ado set {id} state=Resolved"),
    "no-hours": ("effort-гүй", "No hours", "the engineer's own hours: ado set {id} completed=<h> --from-engineer"),
    "over-10h": ("өдөрт > 10 цаг", "Over 10 h in one day", "split the overlapping hours between the tasks that were Active together"),
    "no-build": ("хувилбаргүй", "No build version", "ado set {id} build=<release version> (no pipeline: comment to devops)"),
    "no-pr": ("PR гүй resolved", "Resolved without a PR", "link its PR, or put the PR link in a comment if it could not merge"),
    "no-token": ("token-гүй task", "No Token", "ado set {id} token=<tokens the agents really spent> (never estimate)"),
    "story-no-tasks": ("task-гүй story", "Story without tasks", "create its tasks, or set it Removed with a reason"),
    "story-to-resolve": ("story resolve хийх", "Story ready to resolve", "if all AC are met: ado set {id} state=Resolved"),
    "feature-no-stories": ("story-гүй feature", "Feature without stories", "ask the PO: stories under it, or Removed"),
    "effort-sum": ("effort зөрүүтэй", "Effort differs from the children", "ado rollup {id} --up"),
    "token-sum": ("token зөрүүтэй", "Token differs from the children", "ado rollup {id} --token"),
}
TOKEN_SINCE = "2026-11-26"  # standard v0.6.0 introduced the Token field rule


def _local_day(ts):
    return datetime.datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone().date().isoformat()


def _differs(old, total):
    return (float(old) if old not in (None, "") else None) != total and not (old in (None, "") and total == 0)


def dashboard(days):
    """Findings for the signed-in engineer: Tasks/Bugs/Stories resolved or closed in the last `days` days,
    open stories, and the features/epics above them."""
    out = []

    def add(key, f, iid, detail=""):
        out.append({"block": key, "wiki": BLOCKS[key][0], "label": BLOCKS[key][1], "fix": BLOCKS[key][2].format(id=iid),
                    "id": iid, "type": f.get("System.WorkItemType"), "title": f.get("System.Title"),
                    "project": f.get("System.TeamProject"), "detail": detail})

    win = f"@Today - {int(days)}"
    ids = wiql("SELECT [System.Id] FROM WorkItems WHERE [System.AssignedTo] = @Me AND [System.WorkItemType] IN "
               "('Task','Bug','User Story') AND [System.State] IN ('Resolved','Closed') AND "
               f"([Microsoft.VSTS.Common.ResolvedDate] >= {win} OR [Microsoft.VSTS.Common.ClosedDate] >= {win}) "
               "ORDER BY [System.Id]", top=500)
    per_day = {}
    for it in get_items(ids, expand="relations") if ids else []:
        f, iid = it["fields"], it["id"]
        wtype, res = f["System.WorkItemType"], f.get("Microsoft.VSTS.Common.ResolvedDate")
        if f["System.State"] == "Closed" and not res:
            add("closed-unresolved", f, iid)
        if wtype == "User Story":
            continue
        act, done = f.get(F["activity"]), float(f.get(F["completed"]) or 0)
        if not done:
            add("no-hours", f, iid)
        if (wtype == "Bug" or act in CODING) and not f.get(F["build"]):
            add("no-build", f, iid)
        if act != "Support" and not has_pr(it):
            add("no-pr", f, iid)
        if wtype == "Task" and act != "Support" and f.get(F["token"]) in (None, "") and (res or "")[:10] >= TOKEN_SINCE:
            add("no-token", f, iid)
        if res and done:
            per_day.setdefault(_local_day(res), []).append((iid, done))
    for day, rows in sorted(per_day.items()):
        total = sum(h for _, h in rows)
        if total > 10:
            top = max(rows, key=lambda r: r[1])[0]
            out.append({"block": "over-10h", "wiki": BLOCKS["over-10h"][0], "label": BLOCKS["over-10h"][1],
                        "fix": BLOCKS["over-10h"][2], "id": top, "type": "day", "title": day, "project": None,
                        "detail": f"{num(total)} h: " + " ".join(f"#{i} {num(h)}h" for i, h in rows)})

    sids = wiql("SELECT [System.Id] FROM WorkItems WHERE [System.AssignedTo] = @Me AND [System.WorkItemType] = 'User Story' "
                "AND [System.State] IN ('New','Active','Waiting','Resolved') ORDER BY [System.Id]", top=300)
    kids, stories = story_kids(sids) if sids else ({}, [])
    feats = set()
    for st in stories:
        f, k = st["fields"], kids[st["id"]]
        if not k["tasks"]:
            add("story-no-tasks", f, st["id"])
        elif f["System.State"] != "Resolved" and not k["open"] and not is_tmp(f["System.Title"]):
            add("story-to-resolve", f, st["id"])
        if _differs(f.get(F["token"]), k["token"]):
            add("token-sum", f, st["id"], f"{f.get(F['token']) or '-'} != {k['token']} (tasks)")
        if f.get("System.Parent"):
            feats.add(f["System.Parent"])

    fids = wiql("SELECT [System.Id] FROM WorkItems WHERE [System.AssignedTo] = @Me AND [System.WorkItemType] = 'Feature' "
                "AND [System.State] IN ('New','Active','Resolved')", top=200)
    seen, level = set(), sorted(feats | set(fids))
    while level:  # features, their parent features, then the epics
        seen.update(level)
        items = get_items(level, expand="relations")
        allk = sorted({k for it in items for k in rel_ids(it, KIDS)})
        kf = {k["id"]: k["fields"] for k in get_items(allk, ["System.WorkItemType", "System.State", F["sp"],
                                                              F["effort"], F["token"]])} if allk else {}
        nxt = set()
        for it in items:
            f = it["fields"]
            wtype = f["System.WorkItemType"]
            if wtype not in ("Feature", "Epic"):
                continue
            live = [kf[k] for k in rel_ids(it, KIDS) if k in kf and kf[k]["System.State"] != "Removed"]
            if wtype == "Feature" and not any(x["System.WorkItemType"] in ("User Story", "Feature") for x in live):
                if f["System.State"] != "Removed":
                    add("feature-no-stories", f, it["id"])
            effort = sum(float(x.get(F["sp"]) or 0) if x["System.WorkItemType"] == "User Story"
                         else float(x.get(F["effort"]) or 0) for x in live if x["System.WorkItemType"] in ("User Story", "Feature"))
            tcount = ("User Story", "Feature") if wtype == "Feature" else ("Feature",)
            token = sum(int(x.get(F["token"]) or 0) for x in live if x["System.WorkItemType"] in tcount)
            if _differs(f.get(F["effort"]), effort):
                add("effort-sum", f, it["id"], f"{num(f.get(F['effort'])) or '-'} != {num(effort)} (children)")
            if _differs(f.get(F["token"]), token):
                add("token-sum", f, it["id"], f"{f.get(F['token']) or '-'} != {token} (children)")
            if f.get("System.Parent") and f["System.Parent"] not in seen:
                nxt.add(f["System.Parent"])
        level = sorted(nxt)
    return out


def cmd_check(a):
    found = dashboard(a.days)
    if a.json:
        dump(found)
        return
    if not found:
        print(f"ok: no dashboard blocks for you (last {a.days} days)")
        return
    for key, (wiki_name, _, fix) in BLOCKS.items():
        rows = [x for x in found if x["block"] == key]
        if not rows:
            continue
        print(f"{wiki_name} ({len(rows)}): {fix.format(id='<id>')}")
        for x in rows:
            head = x["title"] if x["type"] == "day" else f"#{x['id']} {SHORT_TYPE.get(x['type'], x['type'])} [{x['project']}] {x['title']}"
            print(f"  {head}" + (f"  · {x['detail']}" if x["detail"] else ""))


def cmd_today(a):
    """Today's Completed Work (my tasks and bugs resolved today) and burned SP (my stories in Resolved, resolved today).
    The day is this machine's local day; WIQL dates follow the profile's time zone, so the query takes a day on each side."""
    d = datetime.date.fromisoformat(a.day) if a.day else datetime.date.today()
    day = d.isoformat()
    lo, hi = (d - datetime.timedelta(days=1)).isoformat(), (d + datetime.timedelta(days=2)).isoformat()
    me_since = (f"[System.AssignedTo] = @Me AND [Microsoft.VSTS.Common.ResolvedDate] >= '{lo}' "
                f"AND [Microsoft.VSTS.Common.ResolvedDate] < '{hi}'")
    work = wiql(f"SELECT [System.Id] FROM WorkItems WHERE {me_since} AND [System.WorkItemType] IN ('Task','Bug')", top=200)
    stories = wiql(f"SELECT [System.Id] FROM WorkItems WHERE {me_since} AND [System.WorkItemType] = 'User Story' "
                   "AND [System.State] = 'Resolved'", top=200)
    rd = "Microsoft.VSTS.Common.ResolvedDate"
    hours = sp = 0.0
    tasks, done = [], []
    for it in get_items(work, [F["completed"], rd]) if work else []:
        f = it["fields"]
        if f.get(rd) and _local_day(f[rd]) == day:
            hours += float(f.get(F["completed"]) or 0)
            tasks.append(it["id"])
    for it in get_items(stories, [F["sp"], rd]) if stories else []:
        f = it["fields"]
        if f.get(rd) and _local_day(f[rd]) == day:
            sp += float(f.get(F["sp"]) or 0)
            done.append(it["id"])
    out = {"day": day, "hours": round(hours, 2), "tasks": tasks, "sp": sp, "stories": done}
    if a.json:
        dump(out)
        return
    print(f"{day}: {num(out['hours'])} h Completed Work ({len(tasks)} tasks/bugs resolved)"
          + (" - over 10 h, split overlapping tasks" if hours > 10 else "")
          + f" · {num(sp)} SP burned ({len(done)} stories Resolved)")


def cmd_support(a):
    """Wiki "Support" / §6.5: a Resolved Support task under the helped person's story, with the helper's hours."""
    if not a.from_engineer:
        raise Refused("the hours are the helping engineer's own: propose them, and pass --from-engineer after they confirm")
    try:
        hours = float(str(a.hours).replace(",", "."))
    except ValueError:
        raise Refused(f"--hours must be a number like 0.75 (got {a.hours})")
    if hours <= 0:
        raise Refused("--hours must be above 0")
    st = get_item(a.story)
    sf = st["fields"]
    if sf["System.WorkItemType"] != "User Story":
        raise Refused(f"a support task goes under the helped person's User Story; #{a.story} is a {sf['System.WorkItemType']}")
    if sf["System.State"] in ("Closed", "Removed"):
        raise Refused(f"story #{a.story} is {sf['System.State']}")
    project = sf["System.TeamProject"]
    warns = check_title("Task", a.title, strip_prefix(sf["System.Title"]))
    check_activity(project, "Support")
    helped = a.helped
    if helped == "me":
        raise Refused("--helped is the person who got the help (they own the task), not you")
    if not helped:
        sa = sf.get("System.AssignedTo")
        helped = sa.get("uniqueName") if isinstance(sa, dict) else sa
        if not helped:
            raise Refused("story has no Assigned To: pass --helped <email of the person you helped>")
    area = sf["System.AreaPath"]
    fields = {F["title"]: a.title, F["area"]: area, F["iter"]: a.iter or current_iteration(project, area),
              F["activity"]: "Support", F["assign"]: helped, F["estimate"]: hours, F["remaining"]: 0.0}
    if a.repo:
        fields[F["tags"]] = f"repo:{a.repo}"
    if a.desc:
        check_secret("description", a.desc)
        fields[F["desc"]] = html_val(a.desc)
    ops = patch_ops(fields) + [{"op": "add", "path": "/relations/-", "value": {
        "rel": LINKS["parent"], "url": f"{BASE}/_apis/wit/workItems/{a.story}"}}]
    res = save(None, ops, a.dry_run, project, "Task")
    ok_line(res, a.dry_run, f" under #{a.story}, assigned to {helped}")
    if a.dry_run:
        print(f"dry-run then: state=Resolved completed={num(hours)} remaining=0")
    else:  # a new item starts New; Resolved is a second update
        res = save(res["id"], patch_ops({F["state"]: "Resolved", F["completed"]: hours, F["remaining"]: 0.0}), False)
        ok_line(res, False)
        hours_check(res["id"], hours, warns)
    warns.append(f"the person you helped subtracts these {num(hours)} h from their own task (Support counts for both)")
    warn(warns)


# ---------------------------------------------------------------- pull requests
def find_repo(project, repo):
    return call("GET", f"/{q(project)}/_apis/git/repositories/{q(repo)}?{API}")


def pr_row(p):
    wid = p["pullRequestId"]
    return (f"!{wid} {p['status']}{' draft' if p.get('isDraft') else ''} [{p['repository']['name']}] "
            f"{p['sourceRefName'].replace('refs/heads/', '')} -> {p['targetRefName'].replace('refs/heads/', '')} "
            f"@{text(p.get('createdBy')).split(' ')[0]} {p['title']}")


def cmd_pr(a):
    if a.pr_cmd == "list":
        crit = [f"searchCriteria.status={a.status}", f"$top={a.n}"]
        if a.mine:
            d = call("GET", f"https://vssps.dev.azure.com/{ORG}/_apis/connectionData")
            crit.append(f"searchCriteria.creatorId={d['authenticatedUser']['id']}")
        if a.repo:
            if not a.project:
                raise Refused("--repo needs --project")
            crit.append("searchCriteria.repositoryId=" + find_repo(a.project, a.repo)["id"])
        u = (f"/{q(a.project)}" if a.project else "") + "/_apis/git/pullrequests?" + "&".join(crit) + f"&{API}"
        prs = call("GET", u).get("value", [])
        for p in prs:
            print(pr_row(p))
        if not prs:
            print("(none)")
    else:  # show
        p = call("GET", f"/_apis/git/pullrequests/{a.id}?{API}")
        print(pr_row(p))
        proj, rid = p["repository"]["project"]["name"], p["repository"]["id"]
        revs = [f"{text(r)}:{ {10: 'approved', 5: 'approved-w-sugg', 0: '-', -5: 'waiting', -10: 'rejected'}.get(r.get('vote'), r.get('vote')) }"
                for r in p.get("reviewers", [])]
        print(f"  merge {p.get('mergeStatus', '-')} | reviewers " + (", ".join(revs) or "-")
              + f" | auto-complete {'set' if p.get('autoCompleteSetBy') else 'NOT set'}")
        wis = call("GET", f"/{q(proj)}/_apis/git/repositories/{rid}/pullRequests/{a.id}/workitems?{API}").get("value", [])
        if wis:
            print("  work items " + " ".join("#" + w["id"] for w in wis))
        if p.get("description"):
            print("  desc: " + text(p["description"], None if a.full else 400).replace("\n", "\n    "))
        if a.threads:
            th = call("GET", f"/{q(proj)}/_apis/git/repositories/{rid}/pullRequests/{a.id}/threads?{API}").get("value", [])
            for t in th:
                cs = [c for c in t.get("comments", []) if c.get("commentType") == "text"]
                if cs and t.get("status") in ("active", "pending", None):
                    loc = (t.get("threadContext") or {}).get("filePath", "")
                    print(f"  thread {t['id']} {t.get('status')} {loc}: {text(cs[0].get('author'))}: {text(cs[0].get('content'), 200)}"
                          + (f" (+{len(cs) - 1} replies)" if len(cs) > 1 else ""))


def cmd_pr_create(a):
    br = a.source.replace("refs/heads/", "")
    if not re.match(r"^(feature|bugfix|hotfix)/[a-z0-9][a-z0-9._-]*$", br):
        raise Refused(f"branch '{br}' must be feature/|bugfix/|hotfix/<descriptive-name> (lowercase)")
    if BRANCH_BAD.search(br.split("/", 1)[1]):
        raise Refused("branch name must describe the content, without the words bug/change/bugfix/засвар/өөрчлөлт/алдаа")
    # Agent guideline §2/§10: PR title and description in English; the description says what changed, why,
    # what was checked where, Lighthouse scores (frontend) and open points.
    desc = sys.stdin.buffer.read().decode("utf-8") if a.desc == "-" else (a.desc or "")
    if CYRILLIC.search(a.title):
        raise Refused("PR title must be in English (Agent guideline §2)")
    ct = re.match(r"^([a-z]+)(\([^)]*\))?!?:", a.title)
    if ct and ct.group(1) not in COMMIT_TYPES:
        raise Refused(f"PR title type '{ct.group(1)}' is not allowed: use one of {'|'.join(COMMIT_TYPES)} (Agent guideline §10)")
    if not desc.strip():
        raise Refused("--desc is required: in English, what changed, why, what was checked where, "
                      "Lighthouse before -> after for frontend pages, open points (Agent guideline §10). '-' reads stdin")
    if len(desc) > 4000:
        raise Refused(f"--desc is {len(desc)} characters; Azure DevOps allows 4000")
    letters = [c for c in desc if c.isalpha()]
    if letters and sum(1 for c in letters if CYRILLIC.match(c)) * 2 > len(letters):
        raise Refused("PR description must be in English (Agent guideline §2); only quoted titles or slugs may stay Cyrillic")
    check_secret("PR description", desc)
    it = get_items([a.task], ["System.WorkItemType", "System.State", "System.TeamProject", "System.Title"])
    if not it:
        raise ApiError(f"#{a.task} not found")
    tf = it[0]["fields"]
    if tf["System.WorkItemType"] not in ("Task", "Bug"):
        raise Refused(f"link exactly one Task or Bug (one task = one PR); #{a.task} is a {tf['System.WorkItemType']}")
    if tf["System.State"] != "Active":
        print(f"warn: task #{a.task} is {tf['System.State']}, expected Active")
    existing = call("GET", f"/_apis/wit/workitems/{a.task}?$expand=relations&{API}").get("relations") or []
    if any(r["rel"] == "ArtifactLink" and "PullRequestId" in r["url"] for r in existing) and not a.allow_second_pr:
        raise Refused(f"#{a.task} already has a PR (one task = one PR). If this is a follow-up for the same task, pass --allow-second-pr")
    project = a.project or tf["System.TeamProject"]
    repo = find_repo(project, a.repo)
    # Feature work goes to dev. A repo's default branch can be main (ecommerce-frontend: main is prod), so it is never the
    # default here, and main/master only with --allow-main, which is passed only when the user asked for that target.
    target = a.target or "dev"
    target = target if target.startswith("refs/") else "refs/heads/" + target
    if target in ("refs/heads/main", "refs/heads/master") and not a.allow_main:
        raise Refused(f"target {target.replace('refs/heads/', '')} is prod: PRs go to dev. Only when the user asked for this target, pass --allow-main")
    if not call("GET", f"/{q(project)}/_apis/git/repositories/{repo['id']}/refs?filter={q(target[len('refs/'):])}&{API}").get("value"):
        raise Refused(f"[{repo['name']}] has no branch {target.replace('refs/heads/', '')}: pass --target with the branch the PR goes to")
    body = {"sourceRefName": "refs/heads/" + br, "targetRefName": target,
            "title": a.title, "description": desc, "isDraft": a.draft, "workItemRefs": [{"id": str(a.task)}]}
    if a.dry_run:
        auto = "auto-complete when it leaves draft" if a.draft else "auto-complete: squash, delete source branch, transition work items"
        print(f"dry-run ok PR [{repo['name']}] {br} -> {body['targetRefName'].replace('refs/heads/', '')} AB#{a.task} \"{a.title}\" ({auto})")
        return
    p = call("POST", f"/{q(project)}/_apis/git/repositories/{repo['id']}/pullrequests?{API}", body)
    pid = p["pullRequestId"]
    url = f"{BASE}/{q(project)}/_git/{q(repo['name'])}/pullrequest/{pid}"
    print(f"ok PR !{pid} AB#{a.task} {url}")
    if a.draft:
        print(f"note: draft PR: when it is ready, run `ado pr-autocomplete {pid}` (Agent guideline §10)")
        return
    set_autocomplete(project, repo, pid)


def set_autocomplete(project, repo, pid):
    """Agent guideline §10: auto-complete right after creating the PR: squash merge, delete the source branch,
    transition the work items. It merges only after the required reviewers approved; branch policies stay in force."""
    body = {"autoCompleteSetBy": {"id": me()["id"]},
            "completionOptions": {"mergeStrategy": "squash", "deleteSourceBranch": True, "transitionWorkItems": True}}
    try:
        call("PATCH", f"/{q(project)}/_apis/git/repositories/{repo['id']}/pullrequests/{pid}?{API}", body)
    except ApiError as e:
        raise ApiError(f"PR !{pid} was created, but auto-complete was not set ({e}): "
                       f"run `ado pr-autocomplete {pid}` or set it in Azure DevOps")
    print(f"ok auto-complete !{pid}: squash, delete source branch, transition work items")


def cmd_pr_autocomplete(a):
    pr = call("GET", f"/_apis/git/pullrequests/{a.id}?{API}")
    repo = pr["repository"]
    project = repo["project"]["name"]
    if pr.get("status") != "active":
        raise Refused(f"PR !{a.id} is {pr.get('status')}: auto-complete only on an active PR")
    if pr.get("isDraft"):
        raise Refused(f"PR !{a.id} is a draft: publish it first, then set auto-complete")
    if a.dry_run:
        print(f"dry-run ok auto-complete !{a.id} [{repo['name']}]: squash, delete source branch, transition work items")
        return
    set_autocomplete(project, repo, a.id)


# ---------------------------------------------------------------- cli
def main():
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(prog="ado", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sp = ap.add_subparsers(dest="cmd", required=True)

    p = sp.add_parser("my", help="my open Tasks/Bugs/Stories")
    p.add_argument("--project")
    p.add_argument("--all", action="store_true", help="any state")
    p.add_argument("--resolved-days", type=int, default=0, metavar="N", help="also Resolved items changed in the last N days")
    p.add_argument("--all-types", action="store_true", help="include Features/Epics")
    p.add_argument("-n", type=int, default=30)
    p.add_argument("--json", action="store_true", help="JSON for tools (Orca ADO Board)")
    p.set_defaults(fn=cmd_my)

    p = sp.add_parser("wi", help="show work items compactly")
    p.add_argument("ids", nargs="+", type=int)
    p.add_argument("--full", action="store_true", help="untruncated description/AC")
    p.add_argument("--json", action="store_true", help="JSON for tools (Orca ADO Board)")
    p.set_defaults(fn=cmd_wi)

    p = sp.add_parser("kids", help="children of an item")
    p.add_argument("id", type=int)
    p.set_defaults(fn=cmd_kids)

    p = sp.add_parser("find", help="search titles")
    p.add_argument("text")
    p.add_argument("--project")
    p.add_argument("--type", help="Task, Bug, 'User Story', Feature, Epic")
    p.add_argument("--all", action="store_true", help="include Removed")
    p.add_argument("-n", type=int, default=20)
    p.set_defaults(fn=cmd_find)

    p = sp.add_parser("wiql", help="run a WIQL query, compact rows")
    p.add_argument("query")
    p.add_argument("--project")
    p.add_argument("-n", type=int, default=50)
    p.set_defaults(fn=cmd_wiql)

    p = sp.add_parser("comments", help="latest comments")
    p.add_argument("id", type=int)
    p.add_argument("-n", type=int, default=5)
    p.add_argument("--full", action="store_true")
    p.set_defaults(fn=cmd_comments)

    p = sp.add_parser("sprint", help="current sprint path of a project")
    p.add_argument("project")
    p.add_argument("--area")
    p.set_defaults(fn=cmd_sprint)

    p = sp.add_parser("check", help="personal dashboard blocks: what to fix (read-only)")
    p.add_argument("--days", type=int, default=30, help="resolved/closed in the last N days (default 30)")
    p.add_argument("--json", action="store_true", help="JSON for tools (Orca ADO Board)")
    p.set_defaults(fn=cmd_check)

    p = sp.add_parser("today", help="today's Completed Work and burned SP (stories Resolved today), read-only")
    p.add_argument("--day", help="another day, yyyy-mm-dd")
    p.add_argument("--json", action="store_true", help="JSON for tools (Orca ADO Board)")
    p.set_defaults(fn=cmd_today)

    p = sp.add_parser("create", help="create task|bug|story|feature (policy-checked)")
    p.add_argument("type", choices=["task", "bug", "story", "feature", "epic"])
    p.add_argument("--parent", type=int, required=True)
    p.add_argument("--title", required=True)
    p.add_argument("--activity")
    p.add_argument("--repo", help="task: repo name -> tag repo:<name>")
    p.add_argument("--estimate", help="task: Original Estimate hours FROM THE ENGINEER (needs --from-engineer)")
    p.add_argument("--from-engineer", action="store_true", help="the engineer confirmed the hours")
    p.add_argument("--assign", help="email or 'me' (task default: me; bug default: the story's developer)")
    p.add_argument("--area")
    p.add_argument("--iter", help="iteration path (default: current sprint)")
    p.add_argument("--desc")
    p.add_argument("--ac", help="story acceptance criteria")
    p.add_argument("--sp", help="story SP: 0.5 1 2 3 5 8")
    p.add_argument("--sp-comment", help="story: SP driver count, posted as a comment")
    p.add_argument("--priority", help="story: 1-10, required, reason as 'P<n>: ...' in --sp-comment; bug: default 5")
    p.add_argument("--approved", help=argparse.SUPPRESS)  # v0.5 flag, no longer needed for stories
    p.add_argument("--repro", help="bug: steps, observed vs expected")
    p.add_argument("--sysinfo", help="bug: environment, OS, test account (no passwords)")
    p.add_argument("--foundin", help="bug: release version where found")
    p.add_argument("--severity", help="bug: '1 - Critical' | '2 - High' | '3 - Medium' | '4 - Low'")
    p.add_argument("--buggy-coder", help="bug: 'Алдаатай кодчилсон' picklist name, e.g. 'Овог.Н' (refusal lists the values)")
    p.add_argument("--dry-run", action="store_true", help="validate with ADO (validateOnly), save nothing")
    p.set_defaults(fn=cmd_create)

    p = sp.add_parser("set", help="update fields: ado set ID state=Active sp=3 ... (policy-checked)",
                      description="keys: " + " ".join(sorted(F)) + " (or a reference name). tags=+a,-b adds/removes. "
                                  "assign=me, iter=current.")
    p.add_argument("id", type=int)
    p.add_argument("pairs", nargs="+", metavar="key=value")
    p.add_argument("--comment", help="also post this comment (required for priority/SP changes, Waiting, Removed)")
    p.add_argument("--from-engineer", action="store_true", help="the engineer confirmed the estimate/completed hours")
    p.add_argument("--dry-run", action="store_true")
    p.set_defaults(fn=cmd_set)

    p = sp.add_parser("link", help="add parent/related/predecessor/successor link")
    p.add_argument("id", type=int)
    for k in ("parent", "related", "predecessor", "successor"):
        p.add_argument("--" + k, type=int)
    p.add_argument("--comment", help="link comment, e.g. 'өмнөх хувилбар'")
    p.add_argument("--dry-run", action="store_true")
    p.set_defaults(fn=cmd_link)

    p = sp.add_parser("comment", help="add a comment ('-' reads stdin)")
    p.add_argument("id", type=int)
    p.add_argument("text")
    p.add_argument("--dry-run", action="store_true")
    p.set_defaults(fn=cmd_comment)

    p = sp.add_parser("rollup", help="feature effort = sum story SP (--up: also the epic); --token: Token sums only")
    p.add_argument("id", type=int)
    p.add_argument("--up", action="store_true")
    p.add_argument("--token", action="store_true", help="recompute Token (story/feature/epic) from children and up the chain; effort untouched")
    p.add_argument("--dry-run", action="store_true")
    p.set_defaults(fn=cmd_rollup)

    p = sp.add_parser("support", help="log help you gave: a Resolved Support task under the helped person's story")
    p.add_argument("story", type=int, help="the helped person's User Story")
    p.add_argument("--title", required=True, help="'<story title without prefix> - <what you helped with>'")
    p.add_argument("--hours", required=True, help="your own hours spent helping, e.g. 0.75")
    p.add_argument("--from-engineer", action="store_true", help="the helping engineer confirmed the hours")
    p.add_argument("--helped", help="email of the person you helped (default: the story's Assigned To)")
    p.add_argument("--repo", help="optional repo:<name> tag")
    p.add_argument("--iter", help="iteration path (default: current sprint)")
    p.add_argument("--desc")
    p.add_argument("--dry-run", action="store_true")
    p.set_defaults(fn=cmd_support)

    p = sp.add_parser("pr", help="pull requests: list | show")
    ps = p.add_subparsers(dest="pr_cmd", required=True)
    pl = ps.add_parser("list")
    pl.add_argument("--project")
    pl.add_argument("--repo")
    pl.add_argument("--mine", action="store_true")
    pl.add_argument("--status", default="active", choices=["active", "completed", "abandoned", "all"])
    pl.add_argument("-n", type=int, default=20)
    pv = ps.add_parser("show")
    pv.add_argument("id", type=int)
    pv.add_argument("--threads", action="store_true", help="open review threads")
    pv.add_argument("--full", action="store_true")
    p.set_defaults(fn=cmd_pr)

    p = sp.add_parser("pr-create", help="create a PR linked to exactly one task (policy-checked)")
    p.add_argument("--repo", required=True)
    p.add_argument("--source", required=True, help="feature/<name> | bugfix/<name> | hotfix/<name>")
    p.add_argument("--target", help="default: dev (never the repo's default branch, which may be prod)")
    p.add_argument("--allow-main", action="store_true", help="allow main/master as the target: only when the user asked for it")
    p.add_argument("--title", required=True, help="in English")
    p.add_argument("--task", type=int, required=True)
    p.add_argument("--desc", required=True, help="in English: what changed, why, what was checked where, "
                   "Lighthouse before -> after (frontend), open points; '-' reads stdin")
    p.add_argument("--project", help="default: the task's project")
    p.add_argument("--draft", action="store_true", help="no auto-complete until it is published (then pr-autocomplete)")
    p.add_argument("--allow-second-pr", action="store_true")
    p.add_argument("--dry-run", action="store_true")
    p.set_defaults(fn=cmd_pr_create)

    p = sp.add_parser("pr-autocomplete", help="set auto-complete on a PR: squash, delete source branch, transition work items")
    p.add_argument("id", type=int)
    p.add_argument("--dry-run", action="store_true")
    p.set_defaults(fn=cmd_pr_autocomplete)

    a = ap.parse_args()
    try:
        a.fn(a)
    except Refused as e:
        print(f"refused: {e}")
        sys.exit(2)
    except ApiError as e:
        print(f"error: {e}")
        sys.exit(1)


if __name__ == "__main__":
    main()
