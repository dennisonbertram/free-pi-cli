# Camera references

Read this before any `create_video` call that uses `reference_videos` or `reference_video_links`.

A camera reference is a short clip. The model copies its camera move and timing onto a new scene. It is not footage to copy.

## 1. Check that you may use it

- Use only a file or a link the user gave you. Never search for a clip yourself.
- The model must have "takes up to N reference videos" on its line in the tool's list. If the chosen model does not, change the model, or use the camera words in section 7 instead.
- A camera reference cannot be combined with `start_image`.
- If the clip is a famous film scene or shows a real face close up, warn the user that the model may refuse it. See "Refusals" in the skill.

## 2. Attach the clip

- A file in the project folder: `reference_videos: ["clips/move.mp4"]`. MP4 or MOV, under 20 MB.
- A link (YouTube, X, Vimeo and similar): `reference_video_links: [{"url": "...", "start_seconds": 76, "end_seconds": 82}]`. The tool downloads only those seconds. It needs yt-dlp and ffmpeg on the user's machine; if they are missing, the tool says so and charges nothing.
- Convert a time like 1:16 to seconds: minutes × 60 + seconds = 76.
- If the user did not give seconds, ask which seconds hold the move.
- Choose a section with one continuous move and no cut inside it.
- Keep it short: 3 to 6 seconds. Clip seconds are charged too. The price in the tool's dialog includes them.
- At most 3 clips, counting files and links together. Seedance wants each clip between 2 and 15 seconds. Wan allows 15 seconds for all clips together.

## 3. Number the clips

Clips are numbered in the order attached: `reference_videos` files first, then `reference_video_links` in order.
- Seedance models: write "@Video1", "@Video2".
- Wan models: write "Video 1", "Video 2".

## 4. Write the camera line

Put this in `camera` (150 characters at most):

"@Video1 sets the camera: <the move in your own words>; match its path, speed and timing exactly"

Say the move in words as well: height, direction, speed. Example: "low, slow sideways track to the right at walking pace". The words alone do not carry the move, and the clip alone is followed loosely. Use both.

## 5. Keep the setting similar, change everything else

- Keep the same kind of place and the same layout: a street clip for a street scene, a water-level clip for a water scene. A clip shot outdoors on a street does not transfer onto a close-up of a ring.
- Change the people, clothes, objects and colors. Describe them concretely in `subject` and `setting`: "adult woman with short grey hair in a white chef's jacket".
- Put this in `avoid`: "people from the reference clip, faces or hair from the clip, costumes or vehicles from the clip, logos". Keep it this short. A long list of things not to copy also weakens the camera move.

## 6. Check the draft for copying

Draft models often copy scenery and clothing from the clip (a truck, a fence, a shirt, sunglasses, a building).
1. Ask the user whether the draft copied anything from the clip.
2. For each copied item, name a different replacement in `subject` or `setting` ("a red cargo tricycle", "every face bare"), and add the copied item to `avoid` ("trucks", "eyewear").
3. Then render again.

## 7. Several clips in a multi-shot video

- Use one clip per shot. Make each clip about as long as its shot (a 3 second clip for a 3 second shot).
- Set `cuts: true` (see "Multi-shot clips" in the skill).
- Name the clip inside the beat, not in `camera`: `0-3s: @Video1 sets the camera for this shot (slow track right); match its path, speed and timing exactly: <what happens>.`
- One clip may drive two shots. A shot may also have no clip; then write its shot size and move in words.
- A beat holds 200 characters. Keep the move description to a few words.

## 8. What transfers well

- Works well: a sideways track at walking pace, a slow arc, a follow shot from behind, a still low angle with someone entering late.
- Works badly: very fast motion with heavy blur, and a clip where the camera barely moves.

## 9. Camera words (for models that take no reference clip)

Put one of these in `camera`:

| Word | Meaning |
|---|---|
| push in | the camera moves toward the subject |
| pull out | the camera moves away |
| arc / orbit | the camera circles the subject |
| crane up / crane down | the camera rises or descends |
| dolly zoom | zoom in while moving out; the background stretches |
| whip pan | a fast sideways snap |
| FPV follow | a tracking shot at subject height |
| handheld float | loose, gently drifting framing |
| locked-off | the camera is fixed, no move at all |
