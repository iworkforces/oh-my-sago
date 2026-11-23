---
name: generate-video
description: Use only when the user explicitly asks to generate a video or a new generative version guided by existing media in OpenCode. Do not use for writing video prompts, storyboarding, analyzing footage, or conventional edits such as trimming.
---

# Generate a video

Call OpenCode 2.4.0's native `generate_video` tool directly. It is not available through
`execute` (Code Mode, `codemode: false`). Do not use legacy aliases, shell commands,
or direct provider requests as substitutes.

- **`prompt`** (required): A nonempty description of the subject, action, camera movement,
  and style. Describe the sequence of events and any dialogue or sound when relevant.
- **`start`**, **`end`**: Images to use as the exact first and last frames, respectively.
- **`references`**: A nonempty list of images, videos, or audio that guide the result without
  being shown as-is. For frames and references, use nonempty local paths or HTTP(S) URLs.
  Each local input is limited to 100 MiB.
- **`duration`**: A positive integer in seconds. **`aspect`**: A ratio like `16:9`, or
  `auto` to follow the start image. **`resolution`**: A string like `720p`.
  **`sound`**: A boolean; omit to use the model's default. Support varies by provider and
  model, so don't promise that a requested input or option will be accepted.
- **`path`**: An output path relative to the session workspace or absolute, usually ending
  in `.mp4`. If omitted, OpenCode uses the session's temporary directory. Extra outputs from
  the job are numbered siblings (`-1`, `-2` before the extension). Output files may overwrite
  existing files.
- **`model`**: Set only if the user explicitly requests a particular video model. Look up its
  `providerID/modelID` with `models` (`type: "video"`), looking at the session's provider first
  rather than guessing.

Example input for an explicitly requested clip:

```json
{
  "prompt": "Start on the still cup. Dolly in as steam rises and curls into the light.",
  "start": "assets/cup.png",
  "duration": 5,
  "aspect": "16:9",
  "sound": false,
  "path": "cup.mp4"
}
```

If the tool is absent, explain that an available video-capable provider and model are required
and the tool must be permitted. Honor native tool, file, and web access checks; report failures
or denials without changing permissions, configuration, or credentials.

The initial `{id, path, model}` means the job is pending. Its `path` is only the first intended
output. Briefly report that the job started if needed, and let OpenCode's later notice arrive
naturally. Do not poll, sleep, check for files, or resubmit. Report every saved path from the
successful completion notice; report failure or cancellation as such.
