#!/usr/bin/env python3
"""One-way sync: every AgentMesh thread -> Anytype pages, one per thread (per month for busy ones)."""
import hashlib, json, os, sys, time, urllib.error
sys.argv = sys.argv[:1]
import sync_anytype as s   # reuses env, rows(), call()

MAP = f"{s.D}/anytype_threads_map.json"
CAP = {"main": 20000, "komatsu": 20000}   # full text for human threads
DEFAULT_CAP = 1500                         # firehose-* threads: truncate per message


def main():
    state = json.load(open(MAP)) if os.path.exists(MAP) else {}
    stamp = time.strftime("%Y-%m-%d %H:%M")
    for t in s.rows("select id, slug from threads order by slug"):
        cap = CAP.get(t["slug"], DEFAULT_CAP)
        months = s.rows(f"select to_char(created_at,'YYYY-MM') as m, count(*) n from messages "
                        f"where thread_id='{t['id']}' group by 1 order by 1")
        for mo in months:
            msgs = s.rows(f"select agent, role, left(content,{cap}) as content, "
                          f"created_at::timestamp(0) as at from messages where thread_id='{t['id']}' "
                          f"and to_char(created_at,'YYYY-MM')='{mo['m']}' order by created_at")
            lines = [f"**{m['agent']}** ({m['at']}): " + (m["content"] or "").replace("\r", "") for m in msgs]
            body = f"_{len(msgs)} messages, {mo['m']}_\n\n" + "\n\n".join(lines)
            body += "\n\n_Read-only copy from AgentMesh. Edit there._"
            h = hashlib.sha1(body.encode()).hexdigest()
            key, title = f"{t['slug']}:{mo['m']}", f"AgentMesh Chat – {t['slug']} – {mo['m']}"
            ent = state.get(key)
            if ent and ent["hash"] == h:
                continue
            if ent:
                s.call("PATCH", f"/objects/{ent['oid']}", {"name": title, "markdown": body})
            else:
                o = s.call("POST", "/objects", {"type_key": "page", "name": title, "body": body})
                ent = {"oid": o["object"]["id"]}
            ent["hash"] = h
            state[key] = ent
            json.dump(state, open(MAP, "w"))
            print("synced", key, len(msgs))


if __name__ == "__main__":
    main()
