# Changelog

All notable changes to this connector are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

- Fixed: a save of one setting keeps the settings beside it as they are stored at that moment. This needs a Cinatra version whose settings service has `update`.
- Fixed: a Gemini disconnect that fails says what is stored now, also when the key's deletion cannot be confirmed.
- Added: the connector takes the host's tool `web_fetch`, which opens a web page at a given address, and states so with `webFetch`. It is sent as Gemini's `url_context`. A call with a model before Gemini 3, or with other tools beside it, is refused with a sentence.
- Changed: `cinatra/logo.svg` is now the current multi-colour Gemini mark.
- Changed: a call that names no model uses the newest Neon model in Google's own model list (`gemini-<version>-neon`; no preview or dated variant). Each process reads the list with its first call and then once a day, and stores nothing. When the list cannot be read or holds no such model, the last answer for the same key in this process stays, and without one the declared default, now `gemini-4-neon`. Google offers Neon on its paid tier only.
- Changed: a call is sent with the thinking level its caller names, else `medium`. A model that does not take that level gets none.
- Added: the setup page has a select for the default model. A saved choice comes first, then "Latest" with the model it stands for, then the text models the key's own list names, without previews. A saved model stays a choice until a person saves "Latest" or clears the connection.
- Changed: a caller's output limit means the answer. A model that thinks (Gemini 3 and later) gets its own maximum of 65,536 tokens instead, because Google counts the thinking toward the limit.
- Changed: an answer that did not end by itself is reported in a plain call, the media call and a stream: `status` and `incompleteReason` carry Google's finish reason, a stream ends with an error, and no tool call of such an answer runs.
- Changed: when Google refuses the default model and offers it on its paid tier only, the error says so and names this setup page.
- Fixed: a thinking level the caller names also reaches a moving alias such as `gemini-flash-latest`.
- Fixed: an answer of the model list that cannot be read, or that holds a blank name, is an error. It never counts as a list.
- Changed: the error of the model list names the API key only when Google refused the key (HTTP 400 with the reason `API_KEY_INVALID`, 401 and 403).
- Security: the error of a call no longer holds the API key, which a rejected request header can quote.
- Changed: a call whose caller names no output limit is sent without one, so the model's own limit applies. Google counts thinking toward the limit, and the former 900 and 4096 tokens could end an answer before its first word.
- Changed: the media call no longer sets `temperature`, which Google deprecates for current Gemini models.
- Fixed: a key saved with blanks around it is kept out of an error also where the error quotes it without them.
- Fixed: the setup page reads the saved key fresh, never a cached one. So the models on offer and the check of a save belong to a key another person has just saved, and a save is refused when the key changes meanwhile.
- Added: the manifest states that the saved connection serves the whole installation (`installationWideConnectionKeys`).

## 0.1.8
- Added: the connector states the price of the image model `gemini-2.5-flash-image` through `readPricing`: the price per image and per million prompt tokens. The numbers are those of core's own price table; a host that reads the statement uses it after a price a person entered and before its price list. A host that does not read it keeps its own prices.
- Security: requests to Gemini no longer carry the `X-Cinatra-MCP-*` headers of the instance's own MCP client, which held its client id and client secret. Gemini never needed them. The connector no longer resolves the host service that builds them. A client secret stored on an instance while an earlier version was in use counts as known to the provider.

## 0.1.7
- Added: the provider adapter states `attachmentInput`, the files a chat or agent attachment may hand to Gemini as a provider file: for models whose id starts with `gemini`, PDF, plain text, Markdown, CSV, JSON, image, audio and video files up to 100 MB, with the label `gemini_file_data`, a 47-hour reuse of an uploaded file and a file reference that is a URL. It equals the rule the host applies today, so behaviour does not change; a host below SDK ABI 2.11.0 does not read it and keeps its own rule.

## 0.1.6
- Added: the `cinatra.llmProvider` block declares `skillDeliveryTransport: "system_prompt_inline"`, the transport this connector's skills reach the model through. It equals the mapping core applies today, so behaviour does not change. The declaration needs SDK ABI 2.10.0, so `sdkAbiRange` is now `^2.10.0`.

## 0.1.5
- The provider adapter states the audio and video media types and the URL hosts Gemini accepts as media input, so the host no longer needs its own lists for them.

## 0.1.3
- Converted the connector to the schema-config surface: configuration renders from a declared config schema instead of a custom React page, configuring fully at runtime with no image rebuild.
- Declared the connector's supported Cinatra SDK ABI range.
- Removed the extension-rendered connection-status pill.
- Re-publishing restores the connector's registry metadata that a prior publisher bug had stripped, fixing installation.
