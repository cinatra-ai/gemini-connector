# Changelog

All notable changes to this connector are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 0.1.6
- Added: the `cinatra.llmProvider` block declares `skillDeliveryTransport: "system_prompt_inline"`, the transport this connector's skills reach the model through. It equals the mapping core applies today, so behaviour does not change. The declaration needs SDK ABI 2.10.0, so `sdkAbiRange` is now `^2.10.0` (cinatra#5112).

## 0.1.5
- The provider adapter states the audio and video media types and the URL hosts Gemini accepts as media input, so the host no longer needs its own lists for them.

## 0.1.3
- Converted the connector to the schema-config surface: configuration renders from a declared config schema instead of a custom React page, configuring fully at runtime with no image rebuild.
- Declared the connector's supported Cinatra SDK ABI range.
- Removed the extension-rendered connection-status pill.
- Re-publishing restores the connector's registry metadata that a prior publisher bug had stripped, fixing installation.
