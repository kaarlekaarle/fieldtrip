# Gallery test copy

`gallery/` is a complete copy of the one-page site **with the new gallery page** between the front
page and the text page. It is served at `https://www.fieldtrip.fi/gallery/` so the client can try it,
while the real site at `https://www.fieldtrip.fi/` is untouched.

- Deployed by `.cpanel.yml` (four files: `index.html`, `app.js`, `gallery.js`, `styles.css`).
- Shares the images, the font and `copytexts.json` with the live site one folder up (`../`), so text
  edits show up here too.
- Reads the photos from `/gallery/manifest.json` and `/gallery/photos/`, which the Drive sync
  (`tools/gallery-sync`) writes into this same folder on the host. Those two are not in git.
- `noindex, nofollow` is set so search engines do not list the copy.

## Differences from the live site files

| File | Gallery copy differs by |
| --- | --- |
| `index.html` | gallery section, `gallery.js` script, `noindex` meta, `../` on the favicon and logo images |
| `styles.css` | white-background fade and gallery styles, `../` on the font |
| `app.js` | gallery as a page in the flow (arrows, fade, keyboard), `../` on the illustration GIFs and `copytexts.json` |
| `gallery.js` | new: grid, zoom and (phones, <= 768 px) swipe carousel |

## Going live

When the client has approved: copy the four files over the root ones, remove every `../` that was
added for the assets (favicon, logos, font, illustrations, `copytexts.json`), delete the `noindex`
meta, add `gallery.js` to the root block of `.cpanel.yml` (with its chmod) and drop the test-copy block.
