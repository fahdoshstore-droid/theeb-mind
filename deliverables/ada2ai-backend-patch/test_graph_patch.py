import sys, types; sys.path.insert(0, sys.argv[1])
from graph import SportsGraphBuilder as SportsGraph
W,H=1920,1080
# normalised -> metres: x = (u-0.5)*105, y = (v-0.5)*68
Hm=[[105,0,-52.5],[0,68,-34],[0,0,1]]
fps=25.0
# 30 m run along x over 5 s (125 frames), sampled every 5 frames
px_per_m = W/105
pos=[{"frame":f,"center":(W/2 + (f/125)*30*px_per_m, H/2)} for f in range(0,126,5)]
tr=types.SimpleNamespace(team=0,positions=pos,velocities=[])
g=SportsGraph(W,H,homography=Hm); g.build_from_tracker({1:tr},fps); d=g.player_nodes[1].to_dict()
print("calibrated:", d["total_distance_meters"], "m  avg", d["avg_speed_mps"], "max", d["max_speed_mps"], d["metric_source"], "samples", len(d["positional_history"]), d["positional_history"][-1])
g2=SportsGraph(W,H); g2.build_from_tracker({1:tr},fps); d2=g2.player_nodes[1].to_dict()
print("uncalibrated:", d2["total_distance_meters"], d2["avg_speed_mps"], d2["metric_source"])
# old behaviour for comparison
import math
old=sum(math.dist(a["center"],b["center"]) for a,b in zip(pos,pos[1:]))/100
print("old code would report:", round(old,2),"m")
# long track: history no longer cut at 50
pos2=[{"frame":f,"center":(100+f,500)} for f in range(200)]
g3=SportsGraph(W,H,homography=Hm); g3.build_from_tracker({2:types.SimpleNamespace(team=0,positions=pos2,velocities=[])},fps)
print("history len:", len(g3.player_nodes[2].to_dict()["positional_history"]), "| limited:", len(g3.player_nodes[2].to_dict(history_limit=50)["positional_history"]))
