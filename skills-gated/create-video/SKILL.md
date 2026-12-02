---
name: create-video
description: Use when the user asks to make, generate, render or animate a video or clip, or to turn an image into video. Follow these steps before every create_video call. Each call spends the user's premium credits.
---

# Create a video

`create_video` spends the user's credits on every call. A vague prompt wastes them.
Follow the steps in order. Do not skip a step. Do not call the tool early.
You cannot watch a video. Never say how a result looks; ask the user.

## Step 1: State the idea

1. Write one sentence: who or what, doing what, for what purpose.
2. If the subject or the purpose is unknown, ask the user. Ask once, at most 3 questions.
3. If the user says "for Instagram", "for TikTok" or "for socials" and the platform or post type is unclear, ask which one. Then read "Formats" below.
4. Do not ask about things you can choose yourself (lens, lighting).

## Step 2: Collect references

Ask once if the user has images or a clip to use. Use only files and links the user gave you.

| Field | What it does | Rule |
|---|---|---|
| `start_image` | The video begins on this exact frame. | Cannot be combined with any reference field below. |
| `end_image` | The last frame. | Only together with `start_image`. |
| `reference_images` | A character, product or look to keep. Up to 4. | Name them in the sections by number: "the jacket from Image 1". On Seedance models write "@Image1". |
| `reference_videos`, `reference_video_links` | A clip whose camera move you reuse. | Read `references/camera-references.md` first. |

If there is a start image, do not describe what is already in it. Describe only what moves and how.

## Step 3: Pick the model from the tool's list

The model list is in the `create_video` tool guidelines, under "Video models". Read it every time. Never invent a model id or a resolution. Never quote a price from memory.

How to read one line: `id — name: summary · 480p@NNNc/s, 720p@NNNc/s · extra notes`
- `NNNc/s` is credits per second of video at that resolution. Lower is cheaper. "(NNN no audio)" is the price when `audio` is "none".
- "takes up to N reference videos": only these models accept a camera reference clip.
- "needs a start image": the model cannot work from text alone. Use it only if the user gave an image.
- The summary says the allowed clip length ("4 to 15 seconds") and whether the model makes sound.

Decide two models, but render only the draft now:
1. **Draft model:** `wan-3.0` at `480p`. If it is not in the list, take the lowest c/s model that fits the need.
2. **Final model:** used only in Step 8, after the user likes the draft or says to skip the draft. Match the need to the summary:
   - Spoken words or lip-sync: a summary that mentions speech, lip-sync or sound.
   - Text on screen: a summary that says it renders text.
   - A camera reference clip: a line that says "takes reference videos".
   - No clear need: offer the user two models from the list, one cheaper and one stronger, and let them pick.

## Step 4: Fill the eight sections

Write one line per section. Use plain, concrete words. No lists of adjectives.
Add only details a camera needs. Do not invent objects, colors, props or events the user did not ask for. When unsure, choose the plain option.

| Section | What to write | Max characters |
|---|---|---|
| `subject` | One main subject: looks, clothing, color. Two at most. Write "adult" for people. | 300 |
| `beats` | What happens, in order. 1 to 6 beats. About one beat per 2 to 3 seconds. | 200 each |
| `camera` | Shot size and ONE move, or "static". Example: "medium close-up, slow push in". | 150 |
| `setting` | Where and when. One place. | 150 |
| `lighting` | One main light and its direction, or the time of day. | 150 |
| `style` | One look. Example: "realistic, shallow depth of field". | 150 |
| `audio` | The sounds or music, or the single word "none". | 200 |
| `avoid` | Things that could appear and must not. A comma list of things. | 200 |

Rules that are easy to get wrong:
- **beats:** start every beat with its time, written exactly like `0-3s: ` or `3-5.5s: ` (start, hyphen, end, `s`, colon). The first beat starts at 0. Each beat starts where the one before ends. The last beat ends at `duration_seconds`. If one beat breaks this, the tool ignores all your times and splits the clip evenly.
- **Clean ending:** the last beat ends on a calm, held moment. Write "then holds still to the last frame". No fast action, no new person and no new camera move in the last 2 seconds.
- **audio, speech:** write the speaker, then the line in straight double quotes: `The baker says: "Fresh bread."` One short line per beat at most. Speech needs a model with sound (Step 3).
- **avoid:** each item must make sense after the word "No". Write "text, logos, extra people". Do not write "no text" or "do not copy the people".
- Describe what you want positively (clothing, hair, age). The avoid list is only a backup.

## Step 5: Check and fix (two passes, then stop)

Read every section against this list. Fix each failure. Prefer cutting over adding.

- [ ] The subject is specific enough to draw (not "a person", "a product").
- [ ] 6 beats or fewer, each under 200 characters. The times start at 0, do not overlap, and end at the duration.
- [ ] Every beat is something a camera can see. No thoughts, no backstory.
- [ ] One camera move (or one per shot in a multi-shot clip, and `cuts: true` is set).
- [ ] The last 2 seconds are calm and held.
- [ ] Setting, lighting and style do not contradict each other.
- [ ] Nothing contradicts a reference image or clip.
- [ ] Nothing was added that the user did not ask for and would be surprised by.
- [ ] No on-screen text unless the user asked for it.
- [ ] No real person's name, brand or logo unless the user supplied it.
- [ ] Nothing from "Refusals" below is in the prompt.

Run the list a second time after fixing. Then stop. If something still fails after the second pass, tell the user what it is. Do not run a third pass.

## Step 6: Set the options

- `duration_seconds`: the shortest whole number that fits the beats and is inside the range in the model's summary. Default 5. If the tool rejects the duration, use a value its message names.
- `aspect_ratio`: only `16:9`, `9:16` or `1:1` exist. Use "Formats" below. Ask if unclear.
- `resolution`: one of the resolutions on the chosen model's line. Draft: the lowest one.
- `name`: a short file name, for example `cafe-reel`.

## Step 7: Show the plan, then call the tool

1. Show the user: the eight sections, duration, aspect ratio, model and resolution.
2. For a draft, say: "This cheap draft shows composition and motion, not the final look."
3. Call `create_video` once. Do not state a price yourself. The tool shows the price in credits and asks the user to confirm. The user answers that dialog, not you. Every call asks again.

## Step 8: Review, then render the final

1. Give the user the saved file path. Ask them to watch it and say what to change.
2. Change only the sections the user names. Keep the rest word for word.
3. When the user approves the draft, repeat Steps 5, 6 and 7 with the final model and a higher resolution.

## Multi-shot clips (cuts)

Use cuts only when the user asks for several angles or a sequence, or the clip is 8 seconds or longer and has clearly different moments. Otherwise make one continuous take and leave `cuts` out.

1. Set `cuts: true`. Without it the model renders one continuous take.
2. One beat is one shot. A call holds 6 shots at most. More shots means several clips; tell the user.
3. Write each beat as: `0-2.5s: <shot size>, <one camera move>: <what happens>.` Do not write "Shot 1"; the tool numbers the shots.
4. Give each shot at least 2 seconds. Shots may have different lengths. Add up the times: the first shot starts at 0, there are no gaps, and the last shot ends exactly at `duration_seconds`.
5. In `camera` write exactly: "Multi-shot. Each shot's camera is named in its beat."
6. Every shot has one shot size and one camera move. Keep subject, setting and lighting the same in all shots. The last shot is the calm one (see "Clean ending").

## Camera reference (reuse the camera move of a clip)

Use this when the user gives a clip or a video link and asks for "the same camera move" or "a video like this one". Read `references/camera-references.md` before the call. The short rules:

1. Attach the actual clip: a file in `reference_videos`, or a link in `reference_video_links` as `{url, start_seconds, end_seconds}`. Never only describe the clip in words.
2. Use only clips and links the user provided. Pick a model whose line says "takes reference videos".
3. In `camera`, name the move: "@Video1 sets the camera: <the move>; match its path, speed and timing exactly". On Wan models write "Video 1" without the @.
4. Keep the new scene in a similar kind of setting (a street clip for a street scene). Change the people, clothes and objects.
5. Add to `avoid`: "people from the reference clip, faces or hair from the clip, costumes or vehicles from the clip, logos".

Example. User: "Use the camera from this video, 1:16 to 1:22: <link>. Make it two hikers on a headland."
- Seconds: 1:16 is 1 × 60 + 16 = 76. 1:22 is 82.
- `reference_video_links`: `[{"url": "<the user's link>", "start_seconds": 76, "end_seconds": 82}]`
- Draft `model`: `wan-3.0`, so `camera` is: "Video 1 sets the camera: eye-level, slow backward dolly as two figures walk toward the lens; match its path, speed and timing exactly"
- `subject`: "two adult hikers in rain jackets, one red, one yellow". Then the other sections as in Step 4.

## Formats (social platforms)

| Where it will be posted | `aspect_ratio` |
|---|---|
| TikTok, Instagram Reels, YouTube Shorts | `9:16` (the default for these) |
| Instagram feed post | `1:1` (4:5 is not available in the tool; say so) |
| YouTube, a website, anything landscape | `16:9` |
| X, LinkedIn | `16:9` or `1:1` |

For TikTok, Reels and Shorts also do this:
- Hook: the main action is already happening in the first beat. No slow build-up.
- Keep the subject in the middle third of the frame. The app covers the top and bottom.
- Keep each clip 6 to 10 seconds. A longer piece is several clips.
- No on-screen text. The user adds captions in the app. Put "text, captions" in `avoid`.
- If the user wants a loop: use a static or steady camera and end in the same pose the clip starts in.

If the tool answers that the model does not allow the aspect ratio, pick another model from the list. Do not change the aspect ratio without telling the user.

## Refusals

Video models refuse some requests. A refused render can still cost credits. Check before the call.

Do not put these in a prompt or a reference:
- A recognisable real person: a name, or a reference that shows a real face close up.
- A famous film or TV scene as the reference clip. Wide shots with small faces, or a shot from behind, are refused less often.
- Chaotic crowds: pushing, falling, spilling drinks, people lifted overhead, sprays, cannons.
- Children in swimwear or underwear, or in romance, violence or danger. Never write these; tell the user you cannot. Prefer adults, and write "adult".

If the tool says the prompt was rejected:
1. Tell the user it was refused and whether the tool said the charge was refunded.
2. Do not send the same prompt again.
3. Offer a milder rewrite: remove the item from the list above, calm the action, or use a different reference clip.
4. Render the rewrite on the draft model first.

## Errors: what to do

| The tool says | Do this |
|---|---|
| Video uses premium (or purchased) credits only | Tell the user to run `/buy-credits`. Stop. |
| Video is not available / not enabled for this account | Tell the user. Do not call again. Do not suggest buying credits. |
| The price changed, nothing was charged | Call again with the same fields. The user confirms the new price. |
| The user declined | Nothing was charged. Ask what to change. Do not call again until asked. |
| Another video is already rendering | Do not submit a new one. Use `resume_video` with that job id, or wait. |
| Too many video requests | Stop for this turn. Tell the user to try again later. |
| The video provider failed | Retry once with the same fields. |
| The server rejected the request: (reason) | Fix exactly the field the reason names (duration, resolution, aspect ratio, a file). Call again. |
| Anything else | Do what the message says. Tell the user in plain words. Do not work around it. |

## Resuming

If the wait was interrupted or the download failed, the render keeps going and is already paid.
Call `resume_video` with the `job_id` from the tool's message. It costs nothing and asks nothing.
Never call `create_video` again for the same render; that would charge a second time.

## Worked example

User: "Make a short Reel of latte art for my café."

**Step 1.** A barista pours latte art into a cup, for the café's Instagram Reels.
**Step 2.** Asked; the user has no images. **Step 3.** Draft model `wan-3.0` at `480p`. **Formats.** Reels: `9:16`, hook in beat 1, subject in the middle third, no text. Four angles, so multi-shot: 4 shots, 9 seconds, `cuts: true`.

**Step 4, first try, and what Step 5 found.** Subject "a barista" (vague). Five beats (too many). "Night café" with "morning sun" (contradiction). Style "cinematic, stunning, 8k" (adjective pile). Ending on a fast hand-over (not calm).

**The call after Step 5:**

```
model: "wan-3.0"
resolution: "480p"
duration_seconds: 9
aspect_ratio: "9:16"
subject: "hands of an adult barista in a dark green apron holding a steel milk jug over a white ceramic cup, centred in the frame"
beats: [
  "0-2s: overhead close-up, slow push in: milk already pours into the espresso in a thin stream.",
  "2-4.5s: side close-up at cup height, static: the stream thins and a white heart forms on the surface.",
  "4.5-6.5s: overhead close-up, static: the jug lifts away and the heart settles.",
  "6.5-9s: front close-up, static: the hands set the cup on the counter, then hold still to the last frame."
]
cuts: true
camera: "Multi-shot. Each shot's camera is named in its beat."
setting: "wooden café counter, morning"
lighting: "soft window light from the left"
style: "realistic, shallow depth of field, warm color"
audio: "quiet café ambience, milk pouring, a cup set down on wood"
avoid: "text, captions, logos, faces, extra people"
name: "cafe-reel"
```

## Before every call

- [ ] All eight sections are filled and inside their length limits.
- [ ] Step 5 ran twice.
- [ ] The user saw the plan for this call.
- [ ] The model id and resolution are copied from the tool's list: the draft model at its lowest resolution, unless the user approved a final render.
- [ ] Every file and link came from the user.
