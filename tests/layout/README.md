# Layout audit

Checks that nothing on the dashboard is hidden or runs off the screen, at any
width. Added with #99, after three card values turned out to be truncated at
every size that is actually used.

Reading the CSS does not settle this. `.user-cards-grid` is
`repeat(auto-fill, minmax(300px, 1fr))`, so a card stays ~330–380px wide
*whatever* the screen is — which makes a laptop a tighter case than a phone,
the opposite of what you would guess. The only reliable answer comes from
measuring the rendered page.

## Run it

```
tests/layout/run.sh
```

Serves the real `dashboard.html` / `dashboard.css` / `dashboard.js` on
`http://localhost:8778/dashboard.html`, with `stub.js` standing in for
`chrome.storage` and seeding ~20 clients shaped like real ones: long
usernames, prices with a per-person suffix, portal appointment dates, a booked
client, an unbooked one.

Open it, set the viewport, paste the audit below into the console.

## The audit

Reports three things, for every visible element:

- **WIDER THAN SCREEN** — the element is wider than the viewport
- **CHOPPED** — text is cut off by `overflow: hidden` or an ellipsis
- **ESCAPES** — the element sticks out past a parent that cannot scroll

```js
(() => {
  const vw = document.documentElement.clientWidth;
  const out = { vw, sideways: document.documentElement.scrollWidth - vw, problems: [] };
  const seen = new Set();
  const lbl = (el) => (el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") +
    ((el.className && typeof el.className === "string")
      ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".") : "")).slice(0, 46);
  document.querySelectorAll("body *").forEach((el) => {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || el.closest("[hidden]")) return;
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) return;
    const k = lbl(el);
    if (r.width > vw + 1 && !seen.has("W" + k)) {
      seen.add("W" + k); out.problems.push(`WIDER THAN SCREEN ${k} ${Math.round(r.width)}px`);
    }
    if ((cs.textOverflow === "ellipsis" || cs.overflowX === "hidden") &&
        el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0 && !seen.has("C" + k)) {
      seen.add("C" + k);
      out.problems.push(`CHOPPED ${k} ${el.clientWidth}<${el.scrollWidth} "${(el.textContent || "").trim().slice(0, 26)}"`);
    }
    const p = el.parentElement;
    if (p) {
      const pcs = getComputedStyle(p);
      if (!["auto", "scroll", "visible"].includes(pcs.overflowX)) {
        const over = r.right - p.getBoundingClientRect().right;
        if (over > 2 && !seen.has("E" + k)) {
          seen.add("E" + k); out.problems.push(`ESCAPES ${k} +${Math.round(over)}px past ${lbl(p)}`);
        }
      }
    }
  });
  out.problems = out.problems.length ? out.problems : "CLEAN";
  return out;
})()
```

Switch to the Booked tab and run it again — the money table is the section
most likely to break, and it is hidden on the Active tab.

## Widths to check

| width | why |
|---|---|
| 360 | the common cheap Android |
| 375 | iPhone |
| 768 | iPad portrait — below the 860px rule, so the money table stacks |
| 1024 | iPad landscape / small laptop — the table is a table again |
| 1440 | laptop |
| 1920 | desktop |

A short window is worth one check too (e.g. 667×375, a phone held sideways):
the modals clamp to `max-height` and scroll internally, and that is what keeps
the Save button reachable.

## Expected

`CLEAN` at every width, on both the Active and Booked tabs, with
`sideways: 0`.
