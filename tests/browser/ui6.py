"""Grid editing inside an open KeePass database: dirty flag, save round trip, lock clears the grid."""
import os
from playwright.sync_api import sync_playwright

S = os.environ.get("VC_TMP", "/tmp/vc-browser")
PAGE = "file://" + os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "dist")) + "/index.html"

with sync_playwright() as p:
    b = p.chromium.launch()
    ctx = b.new_context(accept_downloads=True, viewport={"width": 1400, "height": 900})
    ctx.add_init_script("delete window.showOpenFilePicker; delete window.showSaveFilePicker;")
    page = ctx.new_page()
    errs = []
    page.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
    page.on("pageerror", lambda e: errs.append("PAGEERR " + str(e)))
    page.goto(PAGE)
    page.set_input_files("#file-input", S + "/test.kdbx")
    page.fill("input[name=password]", "hunter2 pw")
    page.click("#cred-form button[type=submit]")
    page.wait_for_selector("tr[data-row]")
    assert page.locator(".dirty").count() == 0, "fresh database must not be dirty"
    page.click(".seg [data-mode=grid]")
    page.wait_for_selector("table.grid td.cell")

    page.locator("td.cell[data-col='username']").first.click()
    page.keyboard.type("grid-edit")
    page.keyboard.press("Enter")
    page.wait_for_timeout(350)
    print("dirty after cell edit:", page.locator(".dirty").count() == 1)
    assert page.locator(".dirty").count() == 1

    page.click(".gridbar [data-action=col-add]")
    page.fill("#prompt-input", "Recovery email")
    page.click("#prompt-form button[type=submit]")
    page.locator("td.cell[data-col='f:Recovery email']").first.click()
    page.keyboard.press("Enter"); page.keyboard.type("me@example.test"); page.keyboard.press("Enter")
    page.wait_for_timeout(350)

    with page.expect_download() as dl:
        page.click("[data-action=db-save]")
    dl.value.save_as(S + "/grid-saved.kdbx")
    page.wait_for_timeout(300)
    print("dirty after save:", page.locator(".dirty").count())
    assert page.locator(".dirty").count() == 0

    page.click("[data-action=db-lock]")
    page.wait_for_timeout(400)
    html = page.content()
    leaked = "grid-edit" in html or "me@example.test" in html
    print("rows in DOM after lock:", page.locator("tr[data-row]").count(), "| leaked text:", leaked)
    assert page.locator("td.cell").count() == 0 and not leaked
    print("errors:", errs)
    assert not errs
    b.close()
