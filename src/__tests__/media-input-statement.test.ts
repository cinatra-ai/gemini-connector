import { describe, it, expect, vi } from "vitest";

// The adapter states the media input Gemini accepts through its `mediaInput`
// member (cinatra-ai/cinatra#5113), so the host needs no list of its own.

// The adapter's request-header builder and log writer come from the
// connector's own `../index`; mock them so the adapter builds without a host.
vi.mock("../index", () => ({
  buildGeminiRequestHeaders: () => ({}),
  writeGeminiLogFile: async () => {},
}));

import { createGeminiProviderAdapter } from "../adapter/gemini-adapter";

// The lists the host accepts for Gemini media input before this change. The
// adapter must state exactly these, so the host reading them changes nothing
// for a person.
const ACCEPTED_MEDIA_TYPES = [
  "audio/wav",
  "audio/mp3",
  "audio/mpeg",
  "audio/aiff",
  "audio/aac",
  "audio/ogg",
  "audio/flac",
  "video/mp4",
  "video/mpeg",
  "video/mov",
  "video/avi",
  "video/x-flv",
  "video/mpg",
  "video/webm",
  "video/wmv",
  "video/3gpp",
];

const NATIVELY_READ_HOSTS = [
  "youtube.com",
  "www.youtube.com",
  "youtu.be",
  "m.youtube.com",
  "music.youtube.com",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
];

function statement() {
  const mediaInput = createGeminiProviderAdapter("k").mediaInput;
  if (!mediaInput) throw new Error("the adapter states no media input");
  return mediaInput;
}

describe("the adapter's media input statement", () => {
  it("states the same media types and video-site hosts the host accepts today", () => {
    const mediaInput = statement();
    expect([...mediaInput.mimeTypes].sort()).toEqual([...ACCEPTED_MEDIA_TYPES].sort());
    expect([...(mediaInput.urlHosts ?? [])].sort()).toEqual([...NATIVELY_READ_HOSTS].sort());
  });

  it("each media type is a bare lowercase type/subtype without parameters, and none repeats", () => {
    const { mimeTypes } = statement();
    for (const mimeType of mimeTypes) {
      expect(mimeType).toMatch(/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/);
    }
    expect(new Set(mimeTypes).size).toBe(mimeTypes.length);
  });

  it("each host is a bare lowercase host name without scheme, port, path or wildcard, and none repeats", () => {
    const urlHosts = statement().urlHosts ?? [];
    for (const host of urlHosts) {
      expect(host).toMatch(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/);
    }
    expect(new Set(urlHosts).size).toBe(urlHosts.length);
  });
});
