# E45 worker notes (11 December)

## What changed
- Tool list (apps/site/src/scan/tool-list.ts): wide screens get two columns (grid, right column 340 px). Left: ticked tools, then Swap a tool. Right: the order panel, sticky at top 16 px. On 700 px and narrower, the grid is a block and the right column is display:contents, so the bottom sticky order bar is as before. Ids and TOOL_FILTER_SCRIPT untouched (no hash change).
- Team key (apps/site/src/history/pages.ts): textarea rows 2 with field-sizing:content, 15 px type, tight padding; Copy stretches to the same height. Phone: 12 px type, narrow Copy, so the whole 68-char key is two lines beside Copy. Select-on-focus, Copy and Copied unchanged. Key still appears only in the box.
- Header (apps/store/src/brand.ts): .nav-menu and its summary have no border, radius, padding box or background. The Menu summary is plain bold text with a small caret. Desktop links row unchanged. Store header uses the same rules (BRAND_STYLE), so it is fixed on deploy.
- Mobile contents drawer on report pages (apps/store/src/article-style.ts): the global details outline removed for .rp-toc-m details (it is a control).

## Measured (local run, Playwright, preview samples)
- 1280 wide: order button at y=500.6 (x=585) at scroll 0 before and after opening Swap a tool, identical. At scroll 700 it sits at y=69.8 both closed and open (sticky).
- 390 wide: button y=716.2 before and after, identical (bottom bar).
- Key box height: 1280 = 48 px (one line, Copy beside at 48); 390 = 48 px (two lines, Copy beside at 48 px tall).
- Not checked: a team page (needs a signed-in team session; not rendered locally), and the store run itself (store header shares BRAND_STYLE; store tests pass).

## Details elements: which keep the outline
- Kept on purpose (content sections): Swap a tool panel, order-page setup details (order-pages.ts), limits Full technical list, report Each tool in words (own style), owner template and gallery details, profiles Show the file inside a table cell (control-like but small and in a table; left boxed), store report rp-checks.
- Already unboxed: tool descriptions (.tc-d), nav-menu, mobile contents drawer.

## Judgment calls
- Desktop order: the note about the hold sits below the panel (count, button, terms line in the box, hold line under it) so the DOM order is unchanged and the phone bar needs no change. The hold line is not inside the box.
- Key text on a 390 phone is 12 px so two lines hold it beside Copy; field-sizing:content needs a modern browser, older ones show the two-row fallback.
- The Menu summary lost its button outline as well as the box (owner said the Menu button sat in a box); the caret keeps it readable as a control.
- Scratch browser script used for the run was removed, not committed.
