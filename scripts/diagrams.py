# Draws the README diagrams into docs/images/: python3 scripts/diagrams.py files
# (python3 scripts/diagrams.py <name> prints one without its own colours, for previewing in a themed page).
# The files use one set of colours that reads on GitHub's light and dark themes.
import html, os, sys
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "docs", "images") + os.sep

def node(x, y, w, title, sub, cls="box", h=56):
    cx = x + w / 2
    g = f'class="{cls}"' if cls != "box" else ''
    rect = f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="8" stroke-width="0.5"{" class=\"box\"" if cls == "box" else ""}/>'
    return (f'<g {g}>{rect}'
            f'<text class="th" x="{cx}" y="{y + 19}" text-anchor="middle" dominant-baseline="central">{html.escape(title)}</text>'
            f'<text class="ts" x="{cx}" y="{y + 38}" text-anchor="middle" dominant-baseline="central">{html.escape(sub)}</text></g>')

def arr(x1, y1, x2, y2, dash=False):
    d = ' stroke-dasharray="4 3"' if dash else ''
    return f'<line x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}" class="arr"{d} marker-end="url(#arrow)"/>'

def seg(d):
    return f'<path d="{d}" fill="none" class="arr"/>'

def label(x, y, text, anchor="middle"):
    return f'<text class="ts" x="{x}" y="{y}" text-anchor="{anchor}" dominant-baseline="central">{html.escape(text)}</text>'

D = {}
GRAY_LINE = 'stroke="#878787" stroke-width="0.5"'

def t(x, y, text, cls="ts", anchor="middle"):
    return f'<text class="{cls}" x="{x}" y="{y}" text-anchor="{anchor}" dominant-baseline="central">{html.escape(text)}</text>'

def pointer(x, y, k=1.0):
    pts = [(0,0),(0,17),(4.5,13),(7.5,20),(10.5,18.7),(7.5,12),(13,12)]
    return '<polygon points="' + " ".join(f"{x+a*k:.1f},{y+b*k:.1f}" for a, b in pts) + '" fill="#FFFFFF" stroke="#2C2C2C" stroke-width="1" stroke-linejoin="round"/>'

# 1. What starts a recording
D["recording-start"] = dict(h=136, title="Starting a recording",
  desc="Your agent calls start_recording on the screen-recorder MCP server, which launches the SCK Recorder helper. The helper records the window to demo.mp4 as plain video.",
  body="".join([
    node(41, 40, 136, "Your agent", "start_recording", "c-purple"),
    node(195, 40, 136, "screen-recorder", "MCP server", "c-teal"),
    node(349, 40, 136, "SCK Recorder", "records the window", "c-teal"),
    node(503, 40, 136, "demo.mp4", "plain video"),
    arr(177, 68, 193, 68), arr(331, 68, 347, 68), arr(485, 68, 501, 68),
  ]))

# 2. Each action becomes a mark
ticks = "".join(f'<line x1="{x}" y1="190" x2="{x}" y2="206" stroke="#B3B3B3" stroke-width="0.5"/>' for x in range(162, 636, 16))
def pill(cx, text):
    return (f'<g class="c-coral"><rect x="{cx-30}" y="40" width="60" height="24" rx="12" stroke-width="0.5"/>'
            f'<text class="ts" x="{cx}" y="52" text-anchor="middle" dominant-baseline="central">{text}</text></g>')
D["recording-marks"] = dict(h=290, title="Each action becomes a mark",
  desc="While the video records continuously, every action the agent takes, such as a click or typing, is saved as a mark in demo.marks.json with its time, kind and position.",
  body="".join([
    t(40, 52, "Agent acts", anchor="start"), t(40, 128, "demo.marks.json", anchor="start"), t(40, 198, "demo.mp4", anchor="start"),
    pill(230, "click"), pill(380, "type"), pill(530, "click"),
    arr(230, 64, 230, 98), arr(380, 64, 380, 98), arr(530, 64, 530, 98),
    node(175, 100, 110, "click · 2.4 s", "at 812, 340"),
    node(325, 100, 110, "type · 4.1 s", "into the field"),
    node(475, 100, 110, "click · 6.0 s", "at 960, 410"),
    '<rect x="150" y="186" width="490" height="24" rx="4" stroke-width="0.5" class="box"/>', ticks,
    f'<line x1="150" y1="240" x2="638" y2="240" class="arr" marker-end="url(#arrow)"/>', t(640, 258, "time", anchor="end"),
  ]))

# 3. Overview: marks and edit become one motion track
D["motion-overview"] = dict(h=336, title="One motion track for preview and export",
  desc="The zoom planner turns demo.marks.json into planned zooms in demo.edit.json, which you can change in the editor. Together they give the motion track, one state per frame. The editor preview and the export both draw from it, so they match exactly.",
  body="".join([
    node(80, 40, 200, "demo.marks.json", "what the agent did"),
    node(400, 40, 200, "demo.edit.json", "zooms, text, style"),
    arr(280, 68, 398, 68), t(339, 56, "planned zooms"),
    node(140, 140, 400, "Motion track", "camera, pointer, rings, text: one state per frame", "c-purple"),
    arr(180, 96, 180, 138), arr(500, 96, 500, 138),
    node(140, 240, 180, "Editor preview", "what you see"),
    node(360, 240, 180, "Export", "what you get"),
    arr(230, 196, 230, 238), arr(450, 196, 450, 238),
  ]))

# 4. Actions become zooms
def X(sec): return 160 + 40 * sec
def window(sec, row):
    return f'<rect class="c-coral" x="{X(sec-0.3)}" y="{80 + 18*row}" width="{40*2.8:.0f}" height="12" rx="3" stroke-width="0.5"/>'
D["zoom-planning"] = dict(h=274, title="How actions become zooms",
  desc="Each action gets a window from 0.3 s before it to 2.5 s after. Windows that overlap or sit close together merge into one zoom, so the camera doesn't bounce in and out. An action on its own gets its own zoom.",
  body="".join([
    t(40, 52, "actions", anchor="start"), t(40, 98, "windows", anchor="start"), t(40, 174, "zooms", anchor="start"),
    *[f'<circle cx="{X(s)}" cy="52" r="5" fill="#D85A30"/>' for s in (1.0, 2.2, 3.0, 9.0)],
    window(1.0, 0), window(2.2, 1), window(3.0, 2), window(9.0, 0),
    f'<g class="c-purple"><rect x="{X(0.7)}" y="160" width="{X(5.5)-X(0.7):.0f}" height="28" rx="6" stroke-width="0.5"/>'
    f'<text class="th" x="{(X(0.7)+X(5.5))/2}" y="174" text-anchor="middle" dominant-baseline="central">one zoom</text></g>',
    f'<g class="c-purple"><rect x="{X(8.7)}" y="160" width="{X(11.5)-X(8.7):.0f}" height="28" rx="6" stroke-width="0.5"/>'
    f'<text class="th" x="{(X(8.7)+X(11.5))/2}" y="174" text-anchor="middle" dominant-baseline="central">zoom</text></g>',
    f'<line x1="150" y1="214" x2="640" y2="214" {GRAY_LINE}/>',
    *[f'<line x1="{X(s)}" y1="210" x2="{X(s)}" y2="218" {GRAY_LINE}/>' + t(X(s), 232, f"{s} s") for s in range(0, 13, 2)],
  ]))

# 5. The camera arrives before the click
D["camera-timing"] = dict(h=270, title="The camera arrives before the click",
  desc="A graph of zoom over time. The camera starts moving early, eases in, and is settled before the click, so the click happens on a still frame.",
  body="".join([
    f'<line x1="100" y1="50" x2="100" y2="210" {GRAY_LINE}/>', f'<line x1="100" y1="210" x2="620" y2="210" {GRAY_LINE}/>',
    t(90, 70, "2×", anchor="end"), t(90, 200, "1×", anchor="end"), t(90, 135, "zoom", anchor="end"),
    '<line x1="240" y1="200" x2="240" y2="210" stroke="#B3B3B3" stroke-width="0.5" stroke-dasharray="3 3"/>',
    '<line x1="380" y1="70" x2="380" y2="210" stroke="#B3B3B3" stroke-width="0.5" stroke-dasharray="3 3"/>',
    '<line x1="440" y1="50" x2="440" y2="210" stroke="#D85A30" stroke-width="1.5"/>',
    '<path d="M100 200 H240 C290 200, 300 74, 380 70 H620" fill="none" stroke="#7F77DD" stroke-width="2.5"/>',
    t(240, 230, "starts moving"), t(380, 230, "settled"), t(440, 248, "click"), t(620, 230, "time", anchor="end"),
  ]))

# 6. The pointer moves like a hand and squeezes on a click
def bez(t_, p0, p1, p2):
    return tuple((1-t_)**2*a + 2*(1-t_)*t_*b + t_**2*c for a, b, c in zip(p0, p1, p2))
P0, P1, P2 = (70, 210), (100, 100), (290, 100)
dots = ""
for i in range(15):
    u = i / 14; sj = 10*u**3 - 15*u**4 + 6*u**5
    x, y = bez(sj, P0, P1, P2)
    dots += f'<circle cx="{x:.1f}" cy="{y:.1f}" r="3.2" fill="#7F77DD"/>'
D["pointer"] = dict(h=290, title="How the pointer moves and clicks",
  desc="Left: the pointer follows a gentle arc to its target. The dots are equal steps in time, close together at the start and end and spread out in the middle: it speeds up, then slows down. Right: on a click the pointer squeezes to 76% of its size, holds, then pops back slightly past full size.",
  body="".join([
    t(40, 40, "Moves like a hand", "th", "start"), t(40, 60, "dots are equal steps in time", anchor="start"),
    dots, pointer(290, 100, 1.1), t(70, 232, "start"), t(300, 140, "target"),
    t(380, 40, "Squeezes on a click", "th", "start"), t(380, 60, "then pops back", anchor="start"),
    f'<line x1="420" y1="90" x2="420" y2="214" {GRAY_LINE}/>', f'<line x1="420" y1="214" x2="636" y2="214" {GRAY_LINE}/>',
    t(412, 112, "100%", anchor="end"), t(412, 192, "76%", anchor="end"),
    '<line x1="420" y1="112" x2="636" y2="112" stroke="#B3B3B3" stroke-width="0.5" stroke-dasharray="3 3"/>',
    '<path d="M420 112 H460 C474 112, 474 192, 490 192 H545 C565 192, 568 98, 590 104 S615 112, 636 112" fill="none" stroke="#7F77DD" stroke-width="2.5"/>',
    t(475, 232, "press"), t(560, 232, "release"),
  ]))

# 7. How an export runs
D["export-pipeline"] = dict(h=352, title="How an export runs",
  desc="ffmpeg decodes demo.mp4 into raw frames in shared memory. Worker threads, one per spare core, each draw a few frames. The frames are put back in order and encoded by ffmpeg with Apple's hardware H.264 encoder into demo.edited.mp4.",
  body="".join([
    node(40, 40, 180, "demo.mp4", "the recording"),
    node(250, 40, 180, "ffmpeg", "decodes to raw frames", "c-teal"),
    node(460, 40, 180, "Shared memory", "no copying needed"),
    arr(220, 68, 248, 68), arr(430, 68, 458, 68),
    seg("M540 96 V120 M140 120 H540"),
    arr(140, 120, 140, 146), arr(340, 120, 340, 146), arr(540, 120, 540, 146),
    node(60, 148, 160, "Thread 1", "a few frames each", "c-purple"),
    node(260, 148, 160, "Thread 2", "a few frames each", "c-purple"),
    node(460, 148, 160, "Thread N", "a few frames each", "c-purple"),
    seg("M140 204 V228 M340 204 V228 M540 204 V228 M140 228 H540"),
    arr(540, 228, 540, 254),
    node(460, 256, 180, "Back in order", "frames 1, 2, 3, …"),
    node(250, 256, 180, "ffmpeg", "Apple hardware H.264", "c-teal"),
    node(40, 256, 180, "demo.edited.mp4", "the finished video"),
    arr(458, 284, 432, 284), arr(248, 284, 222, 284),
  ]))

# 8. The layers of a frame
def layer(i, content, title, sub):
    y = 40 + 56 * i
    poly = f'<polygon points="90,{y} 330,{y} 300,{y+40} 60,{y+40}" fill="#FFFFFF" stroke="#B3B3B3" stroke-width="0.5"/>'
    lead = f'<line x1="318" y1="{y+20}" x2="372" y2="{y+20}" stroke="#B3B3B3" stroke-width="0.5" stroke-dasharray="3 3"/>'
    return poly + content(y) + lead + t(384, y + 12, title, "th", "start") + t(384, y + 30, sub, anchor="start")
L = [
  (lambda y: f'<rect x="160" y="{y+14}" width="70" height="12" rx="3" fill="#444444"/>', "Text", "your titles, on top"),
  (lambda y: pointer(186, y + 8, 1.2), "Pointer", "smeared while it moves"),
  (lambda y: f'<ellipse cx="195" cy="{y+20}" rx="26" ry="13" fill="none" stroke="#D85A30" stroke-width="2"/>', "Click rings", "grow and fade"),
  (lambda y: "".join(f'<rect x="{150+12*k}" y="{y+12}" width="56" height="16" rx="3" fill="#7F77DD" opacity="{o}"/>' for k, o in enumerate((0.2, 0.35, 0.6))), "Motion blur", "while the camera moves"),
  (lambda y: f'<polygon points="120,{y+8} 290,{y+8} 272,{y+32} 102,{y+32}" fill="#E1F5EE" stroke="#0F6E56" stroke-width="0.5"/>', "Recording", "zoomed, rounded corners"),
  (lambda y: f'<polygon points="94,{y+3} 324,{y+3} 298,{y+37} 68,{y+37}" fill="#CECBF6"/>', "Background", "gradient and shadow, at the bottom"),
]
D["frame-layers"] = dict(h=396, title="The layers of a frame",
  desc="Each thread draws a frame from the bottom up: the background, the recording zoomed onto it with rounded corners, motion blur while the camera moves, click rings, the pointer, and text on top.",
  body="".join(layer(i, *l) for i, l in enumerate(L)))

STYLE = """<style>
svg{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif}
.t,.th{fill:#2C2C2C;font-size:14px}.th{font-weight:500}.ts{fill:#5E5E5E;font-size:12px}
.box{fill:#FFFFFF;stroke:#B3B3B3}.arr{stroke:#878787;stroke-width:1.5;fill:none}.head{stroke:#878787}
.c-purple>rect{fill:#EEEDFE;stroke:#534AB7}.c-purple>.th{fill:#3C3489}.c-purple>.ts{fill:#534AB7}
.c-teal>rect{fill:#E1F5EE;stroke:#0F6E56}.c-teal>.th{fill:#085041}.c-teal>.ts{fill:#0F6E56}
.c-coral>rect{fill:#FAECE7;stroke:#993C1D}.c-coral>.th{fill:#712B13}.c-coral>.ts{fill:#993C1D}
rect.c-coral{fill:#FAECE7;stroke:#993C1D}
svg>.th,svg>.ts{fill:#7A7A7A}
</style>
<defs><marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path class="head" d="M2 1L8 5L2 9" fill="none" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></marker></defs>"""

def svg(name, standalone):
    d = D[name]
    head = f'<svg xmlns="http://www.w3.org/2000/svg" width="{680 if standalone else "100%"}" {"height=" + chr(34) + str(d["h"]) + chr(34) if standalone else ""} viewBox="0 0 680 {d["h"]}" role="img">'
    return head + f'<title>{d["title"]}</title><desc>{html.escape(d["desc"])}</desc>' + (STYLE if standalone else "") + d["body"] + "</svg>"

if sys.argv[1:] == ["files"]:
    for name in D:
        open(OUT + name + ".svg", "w").write(svg(name, True) + "\n")
        print("wrote", name)
else:
    print(svg(sys.argv[1], False))
