"""JSON import with column mapping, then the editable grid: cells, columns, paste."""
import json, os
from playwright.sync_api import sync_playwright

S = os.environ.get("VC_TMP", "/tmp/vc-browser")
os.makedirs(S, exist_ok=True)
PAGE = "file://" + os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "dist")) + "/index.html"

data = {"export": {"v": 2}, "accounts": [
    {"site": "GitHub", "who": "ann", "secretword": "pw-one", "where": "https://github.com", "plan": "free", "pin": "1111"},
    {"site": "Mail", "who": "bob", "secretword": "pw-two", "where": "https://mail.test", "plan": "paid"},
    {"site": "Bank", "who": "cy", "secretword": "pw-three", "where": "https://bank.test", "pin": "9999"},
]}
open(S + "/accounts.json", "w").write(json.dumps(data))

def names(page):
    return page.locator("#rows td.cell[data-col='name'] .ct").all_inner_texts()

with sync_playwright() as p:
    b = p.chromium.launch()
    ctx = b.new_context(permissions=["clipboard-read", "clipboard-write"], viewport={"width": 1400, "height": 900})
    page = ctx.new_page()
    errs, reqs = [], []
    page.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
    page.on("pageerror", lambda e: errs.append("PAGEERR " + str(e)))
    page.on("request", lambda r: reqs.append(r.url) if not r.url.startswith(("file:", "data:", "blob:")) else None)
    page.goto(PAGE)

    # ---- JSON import with mapping
    page.set_input_files("#file-input", S + "/accounts.json")
    page.wait_for_selector("#import-form")
    print("detected:", page.inner_text("#imp-summary .lede"))
    rows = {r.locator("td").nth(0).inner_text(): r for r in page.locator("table.map tbody tr").all()}
    print("columns:", {k: r.locator("select").input_value() for k, r in rows.items()})
    assert rows["secretword"].locator("td.ex").inner_text() == "••••••", "password sample must be masked"
    rows["who"].locator("select").select_option("username")
    rows["secretword"].locator("select").select_option("password")
    rows["where"].locator("select").select_option("url")
    rows["site"].locator("select").select_option("name")
    page.screenshot(path=S + "/mapping.png")
    page.click("#imp-go")
    page.wait_for_selector("tr[data-row]")
    print("list names:", page.locator("tr[data-row] .name strong").all_inner_texts())

    # ---- grid
    page.click(".seg [data-mode=grid]")
    page.wait_for_selector("table.grid td.cell")
    print("columns shown:", page.locator("th.gh .gh-label").all_inner_texts())
    assert "pin" in [t.lower() for t in page.locator("th.gh .gh-label").all_inner_texts()]

    # edit a cell with the keyboard: focus, type over, Enter
    cell = page.locator("td.cell[data-col='username']").first
    cell.click()
    page.keyboard.type("zed")
    page.keyboard.press("Enter")
    page.wait_for_timeout(200)
    print("usernames:", page.locator("#rows td.cell[data-col='username'] .ct").all_inner_texts())

    # double-click edit + Escape cancels
    c2 = page.locator("td.cell[data-col='name']").nth(1)
    c2.dblclick()
    page.keyboard.type("SHOULD NOT STICK")
    page.keyboard.press("Escape")
    assert "SHOULD NOT STICK" not in " ".join(names(page))

    # copy a cell
    page.locator("td.cell[data-col='password']").first.click()
    page.keyboard.press("Control+c")
    page.wait_for_timeout(150)
    pw_first = page.evaluate("navigator.clipboard.readText()")
    print("copied cell:", pw_first)
    assert pw_first.startswith("pw-")
    assert page.locator("td.cell[data-col='password'] .ct").first.inner_text().startswith("•")

    # add a column, fill it, rename, hide values
    page.click(".gridbar [data-action=col-add]")
    page.fill("#prompt-input", "Security question")
    page.click("#prompt-form button[type=submit]")
    page.wait_for_selector("th.gh[data-col='f:Security question']")
    page.locator("td.cell[data-col='f:Security question']").first.click()
    page.keyboard.press("Enter")
    page.keyboard.type("First pet?")
    page.keyboard.press("Enter")
    page.wait_for_timeout(200)
    print("new column values:", page.locator("td.cell[data-col='f:Security question'] .ct").all_inner_texts())

    # column menu: set all rows
    page.click("th.gh[data-col='f:plan'] .gh-menu")
    page.click(".menu-item:has-text('Set all')")
    page.fill("#prompt-input", "team")
    page.click("#prompt-form button[type=submit]")
    page.wait_for_timeout(200)
    print("plan after fill:", page.locator("td.cell[data-col='f:plan'] .ct").all_inner_texts())

    # column menu: rename
    page.click("th.gh[data-col='f:plan'] .gh-menu")
    page.click(".menu-item:has-text('Rename')")
    page.fill("#prompt-input", "Tier")
    page.click("#prompt-form button[type=submit]")
    page.wait_for_selector("th.gh[data-col='f:Tier']")
    # rename to a built-in name is refused
    page.click("th.gh[data-col='f:Tier'] .gh-menu")
    page.click(".menu-item:has-text('Rename')")
    page.fill("#prompt-input", "password")
    page.click("#prompt-form button[type=submit]")
    page.wait_for_timeout(150)
    print("refusal toast:", page.locator(".toast.error").last.inner_text())

    # move the pin column into One-time code? use Notes (empty everywhere) and check
    page.click("th.gh[data-col='f:pin'] .gh-menu")
    page.click(".menu-item:has-text('built-in field')")
    page.click("#modal [data-value=notes]")
    page.wait_for_timeout(200)
    print("pin column gone:", page.locator("th.gh[data-col='f:pin']").count() == 0)
    print("notes now:", page.locator("td.cell[data-col='notes'] .ct").all_inner_texts())

    # delete a column (with undo)
    page.click("th.gh[data-col='f:Tier'] .gh-menu")
    page.click(".menu-item:has-text('Delete column')")
    page.click("#modal [data-action=modal-ok]")
    page.wait_for_selector("th.gh[data-col='f:Tier']", state="detached")
    page.click("#btn-undo")
    page.wait_for_selector("th.gh[data-col='f:Tier']")
    print("undo brought Tier back:", page.locator("td.cell[data-col='f:Tier'] .ct").all_inner_texts())

    # add a row, type name, then paste a 2x2 block (spreadsheet style) into username
    before = len(names(page))
    page.click(".gridbar [data-action=row-add]")
    page.keyboard.type("Typed row")
    page.keyboard.press("Enter")
    page.wait_for_timeout(200)
    print("rows:", before, "->", len(names(page)), "| has typed row:", "Typed row" in names(page))
    page.evaluate("navigator.clipboard.writeText('paste-user-1\\tp1\\npaste-user-2\\tp2\\nnew-user\\tp3')")
    last = page.locator("td.cell[data-col='username']").first
    last.click()
    page.keyboard.press("Control+v")
    page.wait_for_timeout(300)
    print("after paste usernames:", page.locator("#rows td.cell[data-col='username'] .ct").all_inner_texts())
    print("toast:", page.locator(".toast").last.inner_text())

    # exports contain the grid edits as custom fields (Vault Convert JSON)
    page.click("[data-action=export].btn")
    page.wait_for_selector("input[name=fmt][value=vault-json]")
    page.click("input[name=fmt][value=vault-json]")
    with page.expect_download() as dl:
        page.click("#exp-download")
    d = dl.value
    d.save_as(S + "/grid-export.json")
    out = json.load(open(S + "/grid-export.json"))
    cf = sorted({f["name"] for it in out["items"] for f in it["customFields"]})
    print("exported custom field names:", cf, "| items:", len(out["items"]))
    page.keyboard.press("Escape")
    page.wait_for_timeout(200)
    page.screenshot(path=S + "/grid.png")
    print("external requests:", reqs)
    print("errors:", errs)
    assert not reqs and not errs
    b.close()
