# Screenshots a page of the browser preview with Microsoft Edge (the same Chromium engine as WebView2). Dev only.
# Usage: python -I tools/screenshot.py <url> <out.png> [--size 1280x800] [--scheme light|dark] [--wait 1500]
#        [--clip x,y,w,h] [--scale 2]
import argparse

from playwright.sync_api import sync_playwright

ap = argparse.ArgumentParser()
ap.add_argument("url")
ap.add_argument("out")
ap.add_argument("--size", default="1280x800")
ap.add_argument("--scheme", default="light", choices=["light", "dark"])
ap.add_argument("--wait", type=int, default=1500)
ap.add_argument("--clip", help="x,y,w,h in CSS pixels")
ap.add_argument("--scale", type=float, default=1)
ap.add_argument("--reduced-transparency", action="store_true")
ap.add_argument("--css", help="extra CSS to inject after load, for debugging")
a = ap.parse_args()
width, height = (int(v) for v in a.size.split("x"))

with sync_playwright() as p:
    browser = p.chromium.launch(channel="msedge")
    page = browser.new_page(viewport={"width": width, "height": height}, device_scale_factor=a.scale, color_scheme=a.scheme)
    if a.reduced_transparency:
        page.context.new_cdp_session(page).send("Emulation.setEmulatedMedia", {"features": [
            {"name": "prefers-reduced-transparency", "value": "reduce"},
            {"name": "prefers-color-scheme", "value": a.scheme}]})
    page.on("console", lambda m: m.type in ("error", "warning") and "favicon" not in m.text and print(f"console.{m.type}: {m.text}"))
    page.on("pageerror", lambda e: print(f"pageerror: {e}"))
    page.goto(a.url)
    if a.css:
        page.add_style_tag(content=a.css)
    page.wait_for_timeout(a.wait)
    clip = None
    if a.clip:
        x, y, w, h = (float(v) for v in a.clip.split(","))
        clip = {"x": x, "y": y, "width": w, "height": h}
    page.screenshot(path=a.out, clip=clip)
    print(f"saved {a.out} ({a.size} @{a.scale}x, {a.scheme}{', clip ' + a.clip if a.clip else ''})")
    browser.close()
