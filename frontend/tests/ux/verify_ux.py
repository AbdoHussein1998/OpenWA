#!/usr/bin/env python3
"""Playwright UX geometry, accessibility, and workflow verification suite for OpenWA frontend.

Serves a built frontend `dist/` directory locally with synthetic API mocks — never contacts a
real backend, uses real customer data, or sends messages.

Usage:
  python frontend/tests/ux/verify_ux.py --dist frontend/dist --mode baseline
  python frontend/tests/ux/verify_ux.py --dist frontend/dist --mode verify --screenshots /tmp/ux
"""

from __future__ import annotations

import argparse
import functools
import http.server
import json
import os
import socketserver
import sys
import threading
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from playwright.sync_api import Page, Route, sync_playwright

NOW_ISO = "2026-12-28T09:50:00.000Z"
NOW_TS = 1798451400

SYNTH_SESSIONS = [
    {
        "id": "11111111-1111-4111-8111-111111111101",
        "name": "Sales",
        "status": "ready",
        "engineLoaded": True,
        "phone": "+201000000001",
        "ownerTeamLeaderId": "tl-1",
        "lastActive": NOW_ISO,
        "createdAt": NOW_ISO,
        "updatedAt": NOW_ISO,
        "proxy": {"assigned": True, "source": "managed"},
    },
    {
        "id": "22222222-2222-4222-8222-222222222202",
        "name": "Cairo Customer Support – Evening Shift",
        "status": "qr_ready",
        "engineLoaded": True,
        "phone": None,
        "ownerTeamLeaderId": "tl-1",
        "lastActive": None,
        "createdAt": NOW_ISO,
        "updatedAt": NOW_ISO,
        "proxy": {"assigned": False, "source": "direct"},
    },
    {
        "id": "33333333-3333-4333-8333-333333333303",
        "name": "support_evening_unbroken_very_long_session_identifier_2026_cairo",
        "status": "disconnected",
        "engineLoaded": True,
        "phone": "+201000000003",
        "ownerTeamLeaderId": None,
        "lastActive": NOW_ISO,
        "createdAt": NOW_ISO,
        "updatedAt": NOW_ISO,
        "proxy": {"assigned": False, "source": "unknown"},
    },
    {
        "id": "44444444-4444-4444-8444-444444444404",
        "name": "دعم القاهرة - Support Team 4",
        "status": "ready",
        "engineLoaded": True,
        "phone": "+201000000004",
        "ownerTeamLeaderId": "tl-1",
        "lastActive": NOW_ISO,
        "createdAt": NOW_ISO,
        "updatedAt": NOW_ISO,
        "restriction": {"kind": "reachout_timelock", "code": "BIZ_QUALITY", "expiresAt": "2027-01-01T00:00:00.000Z"},
        "proxy": {"assigned": True, "source": "managed"},
    },
]

SYNTH_TEAM_LEADERS = [
    {"id": "tl-1", "name": "Cairo Team", "email": "cairo@example.test", "createdAt": NOW_ISO, "updatedAt": NOW_ISO},
    {"id": "tl-2", "name": "Alexandria Team", "email": "alex@example.test", "createdAt": NOW_ISO, "updatedAt": NOW_ISO},
]

SYNTH_AGENTS = [
    {
        "id": "ag-1",
        "name": "Mona Hassan",
        "email": "mona@example.test",
        "teamLeaderId": "tl-1",
        "teamLeader": {"id": "tl-1", "name": "Cairo Team", "email": "cairo@example.test"},
        "assignedSessionId": SYNTH_SESSIONS[0]["id"],
        "assignedSession": {
            "id": SYNTH_SESSIONS[0]["id"],
            "name": SYNTH_SESSIONS[0]["name"],
            "status": "ready",
            "phone": "+201000000001",
            "targetPhone": "+201000000001",
        },
        "templateSendLimit24h": 10,
        "createdAt": NOW_ISO,
        "updatedAt": NOW_ISO,
    },
    {
        "id": "ag-2",
        "name": "Omar Ali",
        "email": "omar@example.test",
        "teamLeaderId": "tl-1",
        "teamLeader": {"id": "tl-1", "name": "Cairo Team", "email": "cairo@example.test"},
        "assignedSessionId": None,
        "assignedSession": None,
        "templateSendLimit24h": None,
        "createdAt": NOW_ISO,
        "updatedAt": NOW_ISO,
    },
]

SYNTH_CHATS = [
    {
        "id": "201000001111@c.us",
        "name": "Nadia Ibrahim",
        "isGroup": False,
        "kind": "individual",
        "unreadCount": 2,
        "timestamp": NOW_TS,
        "lastMessage": "Can I confirm the new delivery time for tomorrow?",
    },
    {
        "id": "201000002222@c.us",
        "name": "Karim Mansour",
        "isGroup": False,
        "kind": "individual",
        "unreadCount": 0,
        "timestamp": NOW_TS - 300,
        "lastMessage": "مرحبا، هل الطلب جاهز؟",
    },
]

SYNTH_MESSAGES = [
    {
        "id": "m-1",
        "waMessageId": "wamid-1",
        "chatId": SYNTH_CHATS[0]["id"],
        "from": SYNTH_CHATS[0]["id"],
        "to": "me",
        "body": "Hello! Can we move delivery to tomorrow after 3 pm? https://example.com/orders/1234567890abcdefghijklmnopqrstuvwxyz",
        "type": "text",
        "direction": "incoming",
        "status": "delivered",
        "timestamp": NOW_TS - 120,
        "createdAt": NOW_ISO,
    },
    {
        "id": "m-2",
        "waMessageId": "wamid-2",
        "chatId": SYNTH_CHATS[0]["id"],
        "from": "me",
        "to": SYNTH_CHATS[0]["id"],
        "body": "Of course, checking with our Cairo courier now.",
        "type": "text",
        "direction": "outgoing",
        "status": "read",
        "timestamp": NOW_TS - 60,
        "createdAt": NOW_ISO,
    },
]

SYNTH_TEMPLATES = [
    {
        "id": "tpl-1",
        "sessionId": SYNTH_SESSIONS[0]["id"],
        "name": "delivery_confirmation",
        "header": "Delivery Update",
        "body": "Hello {{customer_name}}, your order {{order_id}} is confirmed for {{time_window}}.",
        "footer": "Thank you for choosing OpenWA.",
        "createdAt": NOW_ISO,
        "updatedAt": NOW_ISO,
    },
    {
        "id": "tpl-2",
        "sessionId": SYNTH_SESSIONS[0]["id"],
        "name": "arabic_greeting",
        "header": None,
        "body": "مرحبا {{name}}، طلبك رقم {{order_id}} جاهز للشحن.",
        "footer": None,
        "createdAt": NOW_ISO,
        "updatedAt": NOW_ISO,
    },
]


class SpaHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args: Any, directory: str, extra_files: dict[str, Path] | None = None, **kwargs: Any):
        self._extra_files = extra_files or {}
        super().__init__(*args, directory=directory, **kwargs)

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path in self._extra_files:
            content = self._extra_files[parsed.path].read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            self.wfile.write(content)
            return
        candidate = Path(self.directory) / parsed.path.lstrip("/")
        if parsed.path == "/" or (not candidate.exists() and not parsed.path.startswith("/assets/")):
            index = Path(self.directory) / "index.html"
            content = index.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            self.wfile.write(content)
            return
        super().do_GET()

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return


class QuietServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def start_server(dist_dir: Path, extra: dict[str, Path] | None = None) -> tuple[QuietServer, int]:
    handler = functools.partial(SpaHandler, directory=str(dist_dir), extra_files=extra)
    srv = QuietServer(("127.0.0.1", 0), handler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, port


def make_api_handler(role: str = "admin", quota_fail: bool = False):
    def handle(route: Route) -> None:
        url = urlparse(route.request.url)
        path = url.path
        method = route.request.method

        def respond(payload: Any, status: int = 200) -> None:
            route.fulfill(status=status, content_type="application/json", body=json.dumps(payload))

        if path.startswith("/socket.io"):
            route.abort()
            return
        if not path.startswith("/api/"):
            route.continue_()
            return

        if path == "/api/auth/validate":
            respond({"valid": True, "role": role})
            return
        if path == "/api/health":
            respond({"status": "ok", "version": "0.10.2"})
            return
        if path == "/api/sessions":
            if role == "agent":
                respond([SYNTH_SESSIONS[0]])
            else:
                respond(SYNTH_SESSIONS)
            return
        if path == "/api/sessions/stats":
            respond({"total": len(SYNTH_SESSIONS), "active": 3, "ready": 2})
            return
        if path == "/api/stats/overview":
            if role == "admin":
                respond({"messages": {"sent": 120, "received": 140, "today": {"sent": 12, "received": 18}}})
            else:
                respond({"message": "Forbidden"}, status=403)
            return
        if path == "/api/stats/messages":
            if role == "admin":
                respond({"timeSeries": [], "byType": {}, "topChats": []})
            else:
                respond({"message": "Forbidden"}, status=403)
            return
        if path == "/api/webhooks":
            respond([])
            return
        if path == "/api/agent/me":
            respond(SYNTH_AGENTS[0])
            return
        if path == "/api/team-leader/me":
            respond(SYNTH_TEAM_LEADERS[0])
            return
        if path == "/api/team-leader/agents":
            respond(SYNTH_AGENTS)
            return
        if path == "/api/admin/team-leaders":
            respond(SYNTH_TEAM_LEADERS)
            return
        if path == "/api/admin/team-leaders/resources/summary":
            respond({
                "totals": {"teamLeaderCount": 2, "sessionCount": 4, "agentCount": 2, "unassignedSessionCount": 1},
                "teamLeaders": [
                    {"teamLeaderId": "tl-1", "sessionCount": 3, "agentCount": 2, "unassignedSessionCount": 0},
                    {"teamLeaderId": "tl-2", "sessionCount": 0, "agentCount": 0, "unassignedSessionCount": 0},
                ],
            })
            return
        if path == "/api/admin/agents":
            respond(SYNTH_AGENTS)
            return
        if path == "/api/admin/proxies/capabilities":
            respond({"registryEnabled": True, "mutationsEnabled": True, "offlineAssignmentEnabled": False})
            return
        if path == "/api/admin/proxies/assignments":
            respond([])
            return
        if path == "/api/admin/proxies":
            respond([
                {
                    "id": "p-1",
                    "name": "Cairo-Proxy-01",
                    "scheme": "http",
                    "host": "proxy1.example.test",
                    "port": 8080,
                    "status": "DEPLOYED",
                    "capacity": 5,
                    "assignedCount": 1,
                    "freeCount": 4,
                    "authenticationConfigured": False,
                    "secretRequired": False,
                    "lastTestStatus": "SUCCEEDED",
                    "testCurrent": True,
                    "connectionCurrent": True,
                    "engineEligibility": "verified",
                    "lastExitIp": "198.51.100.10",
                    "lastLatencyMs": 42,
                    "lastTestAt": NOW_ISO,
                }
            ])
            return
        if path == "/api/api-keys":
            respond([])
            return
        if path == "/api/audit-logs":
            respond({"data": [], "total": 0})
            return
        if path == "/api/plugins":
            respond([])
            return
        if path == "/api/infra/engines/current":
            respond({"engineType": "baileys"})
            return
        if path == "/api/infra/status":
            respond({"message": "Unavailable"}, status=503)
            return
        if path.endswith("/chats"):
            respond(SYNTH_CHATS)
            return
        if "/contacts/profile-pictures" in path:
            respond({"pictures": {}})
            return
        if path.endswith("/profile-picture"):
            respond({"url": None})
            return
        if path.endswith("/history-actions"):
            respond({"ready": True, "remaining": 3, "serverNow": int(time.time() * 1000), "refetchUntil": 0, "olderUntil": 0})
            return
        if path.endswith("/window") or path.endswith("/window/fill"):
            respond({"messages": SYNTH_MESSAGES, "oldestCursor": "m-1", "total": len(SYNTH_MESSAGES)})
            return
        if path.endswith("/chats/read"):
            respond({"success": True})
            return
        if path.endswith("/templates"):
            respond(SYNTH_TEMPLATES)
            return
        if path.endswith("/messages/send-template") and method == "POST":
            if quota_fail:
                respond({
                    "code": "AGENT_TEMPLATE_SEND_LIMIT_REACHED",
                    "message": "Template send limit reached",
                    "templateSendLimit24h": 10,
                    "used24h": 10,
                    "remaining24h": 0,
                    "retryAfterSeconds": 1800,
                }, status=429)
            else:
                respond({"messageId": "wamid-tpl-1", "timestamp": NOW_TS})
            return
        if path.endswith("/messages/send-text") and method == "POST":
            respond({"messageId": "wamid-out-1", "timestamp": NOW_TS})
            return
        respond({}, status=200)

    return handle


def seed_auth(page: Page, role: str = "admin", lang: str = "en", theme: str = "light") -> None:
    page.add_init_script(f"""
        sessionStorage.setItem('openwa_api_key', 'synth-test-key');
        localStorage.setItem('openwa_user_role', {json.dumps(role)});
        localStorage.setItem('openwa_language', {json.dumps(lang)});
        localStorage.setItem('openwa_theme', {json.dumps(theme)});
    """)


def check_sessions_geometry(page: Page, width: int, height: int) -> list[str]:
    issues: list[str] = []
    res = page.evaluate("""() => {
        const grid = document.querySelector('.sessions-grid');
        if (!grid) return { missing: true };
        const gr = grid.getBoundingClientRect();
        const out = { missing: false, gridOverflow: grid.scrollWidth - grid.clientWidth, docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, headingIssues: [], cardOutside: [] };
        for (const card of grid.querySelectorAll('.session-card')) {
            const cr = card.getBoundingClientRect();
            if (cr.right > gr.right + 1.5 || cr.left < gr.left - 1.5) {
                out.cardOutside.push(card.querySelector('h3')?.textContent?.trim() || 'card');
            }
            const h3 = card.querySelector('h3');
            if (h3 && h3.scrollWidth > h3.clientWidth + 1.5) {
                out.headingIssues.push(`${h3.textContent?.trim()} (scroll ${h3.scrollWidth} > client ${h3.clientWidth})`);
            }
        }
        return out;
    }""")
    if res.get("missing"):
        issues.append(f"Sessions {width}x{height}: .sessions-grid missing")
        return issues
    if res["gridOverflow"] > 1:
        issues.append(f"S1 Sessions {width}x{height}: grid overflow {res['gridOverflow']:.1f}px")
    if res["docOverflow"] > 1:
        issues.append(f"Sessions {width}x{height}: doc overflow {res['docOverflow']:.1f}px")
    for c in res["cardOutside"]:
        issues.append(f"S1 Sessions {width}x{height}: card outside grid: {c}")
    for h in res["headingIssues"]:
        issues.append(f"S1 Sessions {width}x{height}: clipped heading: {h}")
    return issues


def check_send_hittest(page: Page, label: str) -> list[str]:
    issues: list[str] = []
    res = page.evaluate("""() => {
        const btn = document.querySelector('.btn-send-message');
        if (!btn) return { missing: true };
        const r = btn.getBoundingClientRect();
        const room = btn.closest('.chats-room') || btn.closest('.room-container');
        const rr = room ? room.getBoundingClientRect() : null;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const rad = Math.min(r.width, r.height) / 2;
        const off = rad * 0.55;
        const points = [
            [cx, cy],
            [cx - off, cy - off],
            [cx + off, cy + off],
        ];
        const hits = points.map(([x, y]) => {
            const el = document.elementFromPoint(x, y);
            return Boolean(el && (el === btn || btn.contains(el)));
        });
        const svg = btn.querySelector('svg');
        const sr = svg ? svg.getBoundingClientRect() : null;
        return {
            missing: false,
            rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: r.width, h: r.height },
            roomRect: rr ? { left: rr.left, right: rr.right, top: rr.top, bottom: rr.bottom } : null,
            hits,
            svgWidth: sr ? sr.width : 0,
            viewport: { w: window.innerWidth, h: window.innerHeight },
        };
    }""")
    if res.get("missing"):
        return [f"{label}: .btn-send-message missing"]
    r = res["rect"]
    rr = res["roomRect"]
    if rr and (r["right"] > rr["right"] + 1.5 or r["left"] < rr["left"] - 1.5 or r["bottom"] > rr["bottom"] + 1.5):
        issues.append(f"C1 {label}: Send clipped by room (btn {r['left']:.0f}-{r['right']:.0f}x{r['top']:.0f}-{r['bottom']:.0f}, room {rr['left']:.0f}-{rr['right']:.0f}x{rr['top']:.0f}-{rr['bottom']:.0f})")
    if r["right"] > res["viewport"]["w"] + 1 or r["bottom"] > res["viewport"]["h"] + 1 or r["left"] < -1 or r["top"] < -1:
        issues.append(f"E1 {label}: Send outside viewport {res['viewport']} -> {r}")
    if not all(res["hits"]):
        issues.append(f"C1/R1 {label}: Send hit-test failed {res['hits']}")
    if res["svgWidth"] < 16:
        issues.append(f"C2 {label}: Send SVG too narrow ({res['svgWidth']:.1f}px)")
    return issues


def check_rtl_closed_drawer(page: Page) -> list[str]:
    res = page.evaluate("""() => {
        const aside = document.querySelector('aside.sidebar.mobile');
        if (!aside) return { missing: true };
        const r = aside.getBoundingClientRect();
        const visibleOverlap = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(r.left, 0));
        return { missing: false, left: r.left, right: r.right, visibleOverlap, inert: aside.inert || aside.hasAttribute('inert'), visibility: getComputedStyle(aside).visibility };
    }""")
    if res.get("missing"):
        return ["R1 RTL mobile: aside.sidebar.mobile missing"]
    issues = []
    if res["visibleOverlap"] > 0.5 and res["visibility"] != "hidden":
        issues.append(f"R1 RTL mobile: closed drawer overlaps viewport by {res['visibleOverlap']:.1f}px (x={res['left']:.0f}..{res['right']:.0f})")
    if not res["inert"]:
        issues.append("R1 RTL mobile: closed drawer is not inert")
    return issues


def check_draft_preservation(page: Page) -> list[str]:
    issues = []
    textarea = page.locator("textarea.message-text-input")
    draft = "My multiline reply\nLine 2 confirmation"
    textarea.fill(draft)
    # Open template picker
    page.locator(".btn-template-trigger, button[aria-label*='Template'], button[title*='Template']").first.click()
    # Select first template (supports both new popover/sheet list button and legacy native select)
    sel = page.locator("select.template-select")
    if sel.count() > 0:
        sel.select_option(SYNTH_TEMPLATES[0]["id"])
    else:
        page.get_by_role("option", name="delivery_confirmation").first.click()
    # Cancel template mode
    cancel_btn = page.locator("button[aria-label='Cancel'], button[title='Cancel'], button:has-text('Cancel')").first
    cancel_btn.click()
    actual = textarea.input_value()
    if actual != draft:
        issues.append(f"T1 draft lost after template cancel: expected {draft!r}, got {actual!r}")
    return issues


def check_template_picker(page: Page) -> list[str]:
    issues: list[str] = []
    trigger = page.locator(".btn-template-trigger")
    if trigger.count() == 0:
        return ["T2 Templates trigger button missing"]
    label_text = trigger.inner_text().strip()
    if "Template" not in label_text:
        issues.append(f"T2 Templates trigger not labeled: {label_text!r}")
    trigger.click()
    search = page.locator(".template-picker-search input")
    search.wait_for(timeout=5000)
    search.fill("arabic")
    if page.get_by_role("option", name="arabic_greeting").count() != 1:
        issues.append("T2 Template search failed to match arabic_greeting")
    search.fill("")
    page.get_by_role("option", name="delivery_confirmation").first.click()
    # Try submitting with unresolved variables: must show inline alert and stay in template mode
    send_btn = page.locator(".btn-send-message")
    send_btn.click()
    if page.locator(".template-missing-alert").count() == 0:
        issues.append("T2 Unresolved template variables allowed send without inline alert")
    # Check preview wraps cleanly
    overflow = page.evaluate("""() => {
        const el = document.querySelector('.template-preview-text');
        return el ? el.scrollWidth - el.clientWidth : 0;
    }""")
    if overflow > 2:
        issues.append(f"T2 Template preview overflows horizontally by {overflow:.1f}px")
    page.locator("button[aria-label='Cancel'], button:has-text('Cancel')").first.click()
    return issues


def check_viewer_dashboard(page: Page) -> list[str]:
    issues = []
    disconnect_btns = page.get_by_role("button", name="Disconnect")
    if disconnect_btns.count() > 0:
        issues.append(f"D1 Viewer dashboard exposes {disconnect_btns.count()} Disconnect button(s)")
    return issues


def run_suite(dist_dir: Path, mode: str, screenshot_dir: Path | None) -> int:
    host_fixture = Path(__file__).parent / "host-fixture.html"
    srv_app, port_app = start_server(dist_dir)
    srv_host, port_host = start_server(dist_dir, extra={"/host-fixture.html": host_fixture})
    app_url = f"http://127.0.0.1:{port_app}"
    host_url = f"http://127.0.0.1:{port_host}/host-fixture.html"

    findings: list[str] = []
    if screenshot_dir:
        screenshot_dir.mkdir(parents=True, exist_ok=True)

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()

            # 1. S1 Sessions geometry across widths
            ctx = browser.new_context(viewport={"width": 1440, "height": 900})
            page = ctx.new_page()
            page.route("**/*", make_api_handler("admin"))
            seed_auth(page, "admin", "en", "light")
            page.goto(f"{app_url}/sessions", wait_until="networkidle")
            page.locator(".sessions-grid .session-card").first.wait_for(timeout=10000)
            for w in [320, 360, 390, 560, 600, 601, 767, 768, 769, 889, 890, 900, 1000, 1001, 1024, 1280, 1400, 1401, 1440]:
                page.set_viewport_size({"width": w, "height": 900 if w >= 768 else 844})
                page.wait_for_timeout(120)
                findings.extend(check_sessions_geometry(page, w, 900 if w >= 768 else 844))
            if screenshot_dir:
                page.set_viewport_size({"width": 1280, "height": 800})
                page.wait_for_timeout(200)
                page.screenshot(path=str(screenshot_dir / f"{mode}-sessions-1280.png"))
                page.set_viewport_size({"width": 1024, "height": 768})
                page.wait_for_timeout(120)
                page.screenshot(path=str(screenshot_dir / f"{mode}-sessions-1024.png"))
                page.set_viewport_size({"width": 390, "height": 844})
                page.wait_for_timeout(350)
                page.screenshot(path=str(screenshot_dir / f"{mode}-sessions-390.png"))
            # Verify Connected quick-filter card filters down to the 2 ready sessions
            page.set_viewport_size({"width": 1280, "height": 800})
            page.wait_for_timeout(120)
            connected_card = page.locator("button.sessions-summary-card--connected")
            if connected_card.count() == 0:
                findings.append("Sessions: Connected summary filter card missing")
            else:
                connected_card.click()
                page.wait_for_timeout(100)
                shown = page.locator(".sessions-grid .session-card").count()
                if shown != 2:
                    findings.append(f"Sessions: Connected filter expected 2 ready cards, got {shown}")
                connected_card.click()
            ctx.close()

            # 2. C1/C2/T1 Chats composer & template draft preservation
            ctx = browser.new_context(viewport={"width": 900, "height": 600})
            page = ctx.new_page()
            page.route("**/*", make_api_handler("admin"))
            seed_auth(page, "admin", "en", "light")
            page.goto(f"{app_url}/chats", wait_until="networkidle")
            page.locator(".chat-item-card").first.click()
            page.locator("textarea.message-text-input").wait_for(timeout=10000)
            for w, h in [(900, 600), (890, 600), (769, 600), (768, 600), (767, 600), (560, 480), (390, 844), (320, 568), (1280, 800), (1440, 900)]:
                page.set_viewport_size({"width": w, "height": h})
                page.wait_for_timeout(120)
                findings.extend(check_send_hittest(page, f"Chats {w}x{h}"))
            page.set_viewport_size({"width": 1024, "height": 768})
            page.wait_for_timeout(120)
            findings.extend(check_draft_preservation(page))
            findings.extend(check_template_picker(page))
            if screenshot_dir:
                page.set_viewport_size({"width": 900, "height": 600})
                page.wait_for_timeout(120)
                page.screenshot(path=str(screenshot_dir / f"{mode}-chats-900.png"))
            ctx.close()

            # 3. R1 Arabic RTL closed mobile drawer
            ctx = browser.new_context(viewport={"width": 390, "height": 844})
            page = ctx.new_page()
            page.route("**/*", make_api_handler("admin"))
            seed_auth(page, "admin", "ar", "light")
            page.goto(f"{app_url}/chats", wait_until="networkidle")
            page.locator(".chat-item-card").first.click()
            page.locator("textarea.message-text-input").wait_for(timeout=10000)
            page.wait_for_timeout(350)
            findings.extend(check_rtl_closed_drawer(page))
            findings.extend(check_send_hittest(page, "Chats AR 390x844"))
            if screenshot_dir:
                page.screenshot(path=str(screenshot_dir / f"{mode}-rtl-390.png"))
            ctx.close()

            # 4. D1 Viewer dashboard must not show Disconnect
            ctx = browser.new_context(viewport={"width": 1280, "height": 800})
            page = ctx.new_page()
            page.route("**/*", make_api_handler("viewer"))
            seed_auth(page, "viewer", "en", "light")
            page.goto(f"{app_url}/", wait_until="networkidle")
            page.locator(".sessions-table").wait_for(timeout=10000)
            findings.extend(check_viewer_dashboard(page))
            ctx.close()

            # 5. A1 Agent 390px ready session prioritizes chat
            ctx = browser.new_context(viewport={"width": 390, "height": 844})
            page = ctx.new_page()
            page.route("**/*", make_api_handler("agent"))
            seed_auth(page, "agent", "en", "light")
            page.goto(f"{app_url}/agent", wait_until="networkidle")
            page.locator(".chat-item-card").first.click()
            page.locator("textarea.message-text-input").wait_for(timeout=10000)
            box = page.locator("textarea.message-text-input").bounding_box()
            if box and box["y"] + box["height"] > 844:
                findings.append(f"A1 Agent 390x844: composer bottom y={box['y'] + box['height']:.0f} > 844")
            findings.extend(check_send_hittest(page, "Agent 390x844"))
            ctx.close()

            # 6. E1 Cross-origin 560x480 iframe embed fixture (in-memory auth, storage untouched)
            ctx = browser.new_context(viewport={"width": 800, "height": 700})
            page = ctx.new_page()
            page.route("**/*", make_api_handler("admin"))
            page.goto(f"{host_url}?w=560&h=480&src={app_url}/chats?embed=1", wait_until="networkidle")
            fl = page.frame_locator("#openwa-frame")
            if fl.locator("#apiKey").count() > 0:
                fl.locator("#apiKey").fill("synth-test-key")
                fl.locator("button.connect-btn").click()
            fl.locator(".chat-item-card").first.wait_for(timeout=10000)
            fl.locator(".chat-item-card").first.click()
            fl.locator("textarea.message-text-input").wait_for(timeout=10000)
            page.wait_for_timeout(200)
            embed_frame = next(f for f in page.frames if f != page.main_frame and urlparse(f.url).port == port_app)
            res = embed_frame.evaluate("""() => {
                const btn = document.querySelector('.btn-send-message');
                const persistedKey = sessionStorage.getItem('openwa_api_key');
                const persistedRole = localStorage.getItem('openwa_user_role');
                if (!btn) return { missing: true, persistedKey, persistedRole };
                const r = btn.getBoundingClientRect();
                const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                return {
                    missing: false,
                    bottom: r.bottom,
                    right: r.right,
                    h: window.innerHeight,
                    w: window.innerWidth,
                    hit: Boolean(el && (el === btn || btn.contains(el))),
                    persistedKey,
                    persistedRole,
                };
            }""")
            if res.get("missing"):
                findings.append("E1 Embed 560x480: Send missing")
            elif res["bottom"] > res["h"] + 1 or res["right"] > res["w"] + 1 or not res["hit"]:
                findings.append(f"E1 Embed 560x480: Send clipped/unclickable ({res})")
            if res.get("persistedKey") or res.get("persistedRole"):
                findings.append(f"E1 Embed 560x480: Auth leaked into web storage ({res['persistedKey']!r}, {res['persistedRole']!r})")
            if screenshot_dir:
                page.screenshot(path=str(screenshot_dir / f"{mode}-embed-560x480.png"))
            ctx.close()

            # 7. Storage-blocked embed login smoke test
            ctx = browser.new_context(viewport={"width": 560, "height": 480})
            page = ctx.new_page()
            page.add_init_script("""
                const blocked = () => { throw new DOMException('Blocked', 'SecurityError'); };
                Object.defineProperty(window, 'localStorage', { get: blocked });
                Object.defineProperty(window, 'sessionStorage', { get: blocked });
            """)
            page.route("**/*", make_api_handler("admin"))
            page.goto(f"{app_url}/?embed=1", wait_until="networkidle")
            page.locator("#apiKey").fill("synth-test-key")
            page.locator("button.connect-btn").click()
            page.locator(".sessions-table").wait_for(timeout=10000)
            ctx.close()

            # 8. Dark-mode smoke screenshots (optional)
            if screenshot_dir:
                ctx = browser.new_context(viewport={"width": 1280, "height": 800})
                page = ctx.new_page()
                page.route("**/*", make_api_handler("admin"))
                seed_auth(page, "admin", "en", "dark")
                for route_name, path in [("dashboard", "/"), ("sessions", "/sessions"), ("proxies", "/admin/proxies?session=" + SYNTH_SESSIONS[0]["id"])]:
                    page.goto(f"{app_url}{path}", wait_until="networkidle")
                    page.wait_for_timeout(200)
                    page.screenshot(path=str(screenshot_dir / f"{mode}-{route_name}-dark.png"))
                ctx.close()

            browser.close()
    finally:
        srv_app.shutdown()
        srv_host.shutdown()

    print(f"=== UX {mode} findings ({len(findings)}) ===")
    for item in findings:
        print(f"  - {item}")
    return 1 if (mode == "verify" and findings) else 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dist", required=True, type=Path)
    parser.add_argument("--mode", choices=["baseline", "verify"], default="verify")
    parser.add_argument("--screenshots", type=Path, default=None)
    args = parser.parse_args()
    if not args.dist.exists():
        print(f"dist directory not found: {args.dist}", file=sys.stderr)
        return 2
    return run_suite(args.dist.resolve(), args.mode, args.screenshots)


if __name__ == "__main__":
    raise SystemExit(main())
