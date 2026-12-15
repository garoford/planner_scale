"""Adaptador opcional a la instalación de Remote Control del usuario."""
import json
import sys
from pathlib import Path

root = Path.home() / ".local/share/remote-control"
sys.path.insert(0, str(root))
from remote_control import devlocal as rc


def proxy_port():
    for socket in rc.listening():
        if not socket["process"].startswith("python"):
            continue
        args = rc._cmdline(socket["pid"]).split()
        if "remote_control.proxy" in args and "--listen" in args:
            addr = args[args.index("--listen") + 1]
            if addr.endswith(":" + str(socket["port"])):
                return socket["port"]
    return 0


def run(req):
    proxy = proxy_port()
    if req["op"] == "detect" or not proxy:
        base = rc.subdomain_base()
        return {"available": bool(proxy), "base": base}
    # RC reescribe Host y Origin al publicar Planner.
    if not req["direct"] and any(x["port"] == req["planner"] for x in rc.load_shares().values()):
        return {"locked": True}
    own = {proxy}
    data = rc.payload(own, fresh=True)
    if req["op"] == "list":
        return {**data, "proxy": proxy}
    port = req["port"]
    item = next((x for x in data["items"] if x["port"] == port), None)
    if not item or (not item["web"] and not item["share"]):
        return {"error": "El entorno ya no está disponible."}
    if req["op"] == "stop":
        if port == req["planner"] or item.get("down") or not item["web"]:
            return {"error": "No se puede detener este entorno."}
        error = rc.stop(port, own | {req["planner"]})
    else:
        if req["on"] and not item["web"]:
            return {"error": "El entorno no responde."}
        change = rc.share_tunnel if req["op"] == "tunnel" else rc.share
        result = change(port, req["on"], item["name"][:60], item["addr"], proxy_port=proxy)
        error = result if isinstance(result, str) else ""
    return {"error": error} if error else {**rc.payload(own, fresh=True), "proxy": proxy}


print(json.dumps(run(json.load(sys.stdin))))
