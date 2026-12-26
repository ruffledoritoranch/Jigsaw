# Private jigsaw

A barebones multiplayer jigsaw using default browser controls. The only CSS sizes the canvas/image and enables touch dragging.

## Run

Requires Node.js 20 or newer. Open a terminal inside this folder:

```sh
node server.mjs
```

Open http://localhost:3000. Choose an image, name and piece count, then Create room or Play solo. With no image selected, a numbered sample is used. Share the room's invitation link. Drag pieces into the central frame; drag empty space to pan. Use zoom for smaller pieces.

Choose **Pen** to draw black pixels behind the puzzle or **Eraser** to remove background pixels. **Size** sets the square brush width (1–64 pixels). Choose **Move** to drag puzzle pieces and pan again. Drawing works with a mouse or touch. It stays attached to the table while panning/zooming. Pen and eraser never edit the puzzle image or remove pieces.

Local ink appears immediately. Drawing segments are sent while the pointer is held down, in roughly 120 ms batches, and other players receive them through the same 250 ms sync cycle as piece movements. Actual delay includes network time. Anyone in the room may erase any background ink. Joining/reconnecting restores the shared background, which lives only in room memory and is cleared with the room. The pen is black; no colors, vector editing or whole-stroke deletion are added.

To update an older installation, replace all project files, restart Node, and hard-refresh the page (Ctrl+F5 on Windows). For hosted deployments, upload all updated files and redeploy. Old in-memory rooms are cleared by restart; create a new room.

## Changes in this revision

- Added shared pixel pen/eraser tools on a separate background layer, with live updates while drawing, partial erasing, and drawing recovery on join/reconnect. The plain browser controls and existing puzzle behavior are retained.
- The puzzle frame follows the actual image aspect ratio: square, portrait, landscape, or panorama. The image is resized without cropping or padding; grid orientation adapts while keeping the selected number of pieces. The same dimensions are used for solo play and every player in a room.
- Removed the persistent streaming connection that could fail while sending a larger image. Multiplayer uses ordinary JSON requests, polling changes every 250 ms while connected. Only changed pieces/events are sent; the image is delivered at creation/join, not on every poll.
- Automatic retries and an explicit Reconnect button. Piece grabs confirm access directly, without waiting for a streaming connection. Ended/expired rooms show their actual error.
- Piece options: 48, 108, 192, 300, 500, 1000. Default: 108. Both client and server accept these counts.
- No application-imposed original-file byte limit. The browser still needs enough memory to decode the selected file. Images are resized locally before sharing.
- Removed branding, decorative layout, themes, custom controls, marketing text, dialogs and decorative canvas effects.

## Hosting

Online multiplayer needs a running Node web service with HTTPS; static-only hosting cannot run this server. Use a single Node process/instance. The server honors PORT and HOST and defaults to port 3000 on 0.0.0.0. Preserve the original Host header at your proxy. /health is available for health checks. No streaming/proxy-buffering configuration is needed. No npm dependencies or build step are required.

For Render: Node runtime, build command `npm install`, start command `node server.mjs`. Create the puzzle on the hosted HTTPS address; a localhost invitation only works on the same computer. The website has not been deployed by this download.

Rooms exist only in process memory. A restart, redeploy, or sleeping host clears them. Rooms expire after six hours. Up to eight players per room. Locking prevents new players; existing credentials can reconnect. Idle players release held pieces after approximately 15–17 seconds without requests.

## Image privacy

The original remains in the browser. A JPEG copy resized to fit within 1176 × 840 pixels is shared through server memory. It retains the image proportions without added borders or cropping and strips source-file metadata. Smaller pictures are not enlarged during this resize. Transparent source pixels are flattened onto white for JPEG. There is no public gallery, image database, analytics, third-party script, or intentional image disk write.

Room/invitation/player/host credentials use secure random bytes. Invitation credentials are in the URL fragment; API access needs authorization. Share links only with trusted people. The server operator and admitted players can access the resized image. Players can save it or take screenshots. Deleting a room cannot erase their copies. Process memory is not a forensic secure-erasure guarantee; host-level logging, swap and snapshots are outside this app's control.

Original-file selection has no byte cap. API JSON requests are limited to 4 MiB as a separate server guard; the browser sends only the much smaller resized JPEG, not the original image.

## Tests

```sh
node --test test.mjs
```

Covers pixel rasterization, shared drawing/partial erasing, idempotent stroke retries, drawing recovery after a long disconnect, square/portrait/panorama board proportions and snapping, large-image creation/join, finite authenticated sync, all six piece counts, conflicting grabs, movement, reconnect replay, room locking/deletion and invalid requests.
