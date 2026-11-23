---
name: generate-image
description: Use only when the user explicitly asks to create an image or make a generative edit to an existing image in OpenCode. Do not use for writing image prompts, brainstorming, or analyzing existing images.
---

# Generate or edit an image

Call OpenCode 2.4.0's native `generate_image` tool directly. It is not available through
`execute` (Code Mode, `codemode: false`). Do not use legacy aliases, shell commands,
or direct provider requests as substitutes.

- **`prompt`** (required): A nonempty description of the subject, composition, style, and any
  text to render. For edits, say what to change and what to preserve.
- **`images`**: An ordered list of 1–8 nonempty local paths or HTTP(S) URLs, used as edit
  sources or references. Each input must be PNG, JPEG, WebP, or GIF, at most 20 MiB.
  Omit this field when there are no inputs. The model must support image inputs when supplied.
- **`path`**: An optional output path, relative to the session workspace or absolute. OpenCode
  replaces the extension with the output's actual format and may overwrite an existing file.
  If omitted, OpenCode uses the session's temporary directory.
- **`model`**: Set only if the user explicitly requests a particular model or variant. Use
  `providerID/modelID` or `providerID/modelID#variant`. Look up the ID with `models`
  (`type: "image"`), looking at the session's provider first rather than guessing.

Example input for an explicitly requested edit:

```json
{
  "prompt": "Change the background to pale blue. Keep the product, lighting, and label unchanged.",
  "images": ["assets/product.png"],
  "path": "product-blue.png"
}
```

One call produces one image. Call once per requested image; don't repeat a request unless the
user asks. If the tool is absent, explain that an available image-capable provider and model
are required and the tool must be permitted. Honor native tool, file, and web access checks;
report failures or denials without changing permissions, configuration, or credentials.

The initial `{id, path, model}` means the job is pending. Its `path` is a stem, not a saved file.
Briefly report that the job started if needed, and let OpenCode's later notice arrive naturally.
Do not poll, sleep, check for the file, or resubmit. Report the exact saved path only after a
successful completion notice; report failure or cancellation as such.
