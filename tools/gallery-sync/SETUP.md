# Gallery sync: setup

`sync.php` publishes a Google Drive folder as the site's gallery. The client adds,
removes or renames photos in Drive; within about 15 minutes the site shows the change.
Nothing about this runs in a visitor's browser: visitors only ever fetch finished files
from the site's own hosting.

```
Drive folder -> sync.php (cron, on the hosting) -> public_html/gallery/manifest.json
                                                   public_html/gallery/photos/*.webp
```

`public_html/gallery/` also holds the gallery test copy of the site (`index.html` and
friends, deployed from this repository's `gallery/` folder, see `gallery/TEST-COPY.md`).
The sync only ever writes `manifest.json` and touches `photos/`, and the deploy only copies
four named files, so the two never overwrite each other.

Everything here is generic. The real folder ID, the key and the paths live only on
the server, never in this repository.

## One-time setup

### 1. Google Cloud (new project, used only for FieldTrip)
1. console.cloud.google.com -> create a project, e.g. "fieldtrip-site".
   Do not reuse another client's project: credentials are never shared across clients.
2. APIs & Services -> Library -> enable **Google Drive API**.
3. APIs & Services -> Credentials -> Create credentials -> **Service account**. No roles needed.
4. Open the service account -> Keys -> Add key -> JSON. A `.json` file downloads. Keep it private.
5. Copy the service account's e-mail (`something@project.iam.gserviceaccount.com`).

### 2. Drive folder
- Share the photo folder with the service account's e-mail as **Viewer**.
- Share it with the people who will manage the photos (the client) as **Editor**.

### 3. Put the key and config on the server (outside `public_html`)
```
~/fieldtrip-gallery/service-account.json    (chmod 600)
~/fieldtrip-gallery/config.json             (copy of config.example.json, filled in)
```
`drive_folder_id` is the last part of the folder's URL.

### 4. Test, then run
The script lives in the deployed repository, which is outside the web root:
`~/repositories/fieldtrip/tools/gallery-sync/sync.php`

```
php ~/repositories/fieldtrip/tools/gallery-sync/sync.php --config=$HOME/fieldtrip-gallery/config.json --dry-run
php ~/repositories/fieldtrip/tools/gallery-sync/sync.php --config=$HOME/fieldtrip-gallery/config.json
```
`--dry-run` only reads the folder and says what it would do; it writes nothing.

### 5. Schedule it (cPanel -> Cron Jobs)
Every 15 minutes, with output to a log file so cPanel does not e-mail every run:
```
*/15 * * * * /usr/local/bin/php $HOME/repositories/fieldtrip/tools/gallery-sync/sync.php --config=$HOME/fieldtrip-gallery/config.json >> $HOME/fieldtrip-gallery/sync.log 2>&1
```

## How the client uses it
- **Add** a photo: drop a JPEG/PNG/WebP into the Drive folder.
- **Remove** a photo: delete it from the folder.
- **Order**: the website shows the photos in a new random order every time the gallery
  is opened, so the order in Drive does not matter for what visitors see. It matters for
  one thing only: the gallery shows at most **30** photos, and when the folder holds more,
  the first 30 in Drive order are used. To pick which ones, start the name with a 1-3 digit
  number: `01_sauna.jpg`, `02_lake.jpg`. Unnumbered photos come after the numbered ones,
  alphabetically. (A name that starts with a year, like `2026_09_23_...`, is not an order number.)
- **Replace** a photo: upload a new file (or a new version); the site picks it up.
- The file name, without the number and extension, is published in the manifest
  as the photo's `name`, so do not put anything private in file names.

## Safety behaviour (so a Drive hiccup cannot break the site)
- If Drive or the key fails, the live gallery stays exactly as it was.
- If a folder suddenly looks empty (for example it was un-shared), the sync refuses to
  empty the live gallery. Run once with `--allow-empty` if that is really intended.
- If one photo fails, the rest still publish and that photo keeps its previous version.
- Copies of removed photos are deleted 7 days after they leave the manifest.
- Only one sync runs at a time.
- The script refuses to run if the key file is inside `public_html`.

## Manifest format (`/gallery/manifest.json`)
```json
{
  "version": 1,
  "updatedAt": "2026-12-17T12:00:00Z",
  "images": [
    {
      "id": "<drive file id>", "name": "sauna", "rev": "<10 chars of the file checksum>",
      "desk":  { "src": "/gallery/photos/<id>-<rev>-desk.webp",  "width": 2560, "height": 1707 },
      "phone": { "src": "/gallery/photos/<id>-<rev>-phone.webp", "width": 1200, "height": 800 }
    }
  ]
}
```
The array order is the Drive order (the site shuffles it and keeps the first 30). Widths
and heights are real, so a layout can reserve space before an image loads; the gallery page
(`gallery.js`) lays out all photos from them without waiting for the images.
