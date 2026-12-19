/**
 * Tests for the standard attribute surface (see
 * docs/specs/enterprise/opentelemetry.md): what every record carries, and how
 * the opt-in repository dimension is derived from a git remote.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const execFileSyncMock = vi.fn();
vi.mock("node:child_process", async () => {
  const actual =
    await vi.importActual<typeof import("node:child_process")>(
      "node:child_process",
    );
  return {
    ...actual,
    execFileSync: (...args: unknown[]) => execFileSyncMock(...args),
  };
});

const mockAnonymousId = vi.fn().mockReturnValue("anon-id");
vi.mock("@core/utils/anonymousId.js", () => ({
  getOrCreateAnonymousId: () => mockAnonymousId(),
}));

describe("standard attributes", () => {
  let attributes: typeof import("@core/telemetry/attributes.js");
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(async () => {
    originalEnv = { ...process.env };
    execFileSyncMock.mockReset();
    mockAnonymousId.mockReturnValue("anon-id");
    delete process.env.TERM_PROGRAM;
    delete process.env.TERM;
    vi.resetModules();
    attributes = await import("@core/telemetry/attributes.js");
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe("identity", () => {
    it("should use the anonymous id", () => {
      // One id per machine, no PII — the same contract the events always had.
      expect(attributes.getTelemetryAttributes()).toEqual({
        "user.id": "anon-id",
      });
    });
  });

  describe("terminal type", () => {
    it("should prefer TERM_PROGRAM over TERM", () => {
      process.env.TERM_PROGRAM = "vscode";
      process.env.TERM = "xterm-256color";

      expect(attributes.getTerminalType()).toBe("vscode");
    });

    it("should be undefined when the environment says nothing", () => {
      expect(attributes.getTerminalType()).toBeUndefined();
    });
  });

  describe("getServiceVersion", () => {
    it("should report the version of the package it shipped in", () => {
      const manifest = JSON.parse(
        readFileSync(new URL("../../../package.json", import.meta.url), "utf-8"),
      ) as { version: string };

      expect(attributes.getServiceVersion()).toBe(manifest.version);
    });

    it("should resolve the manifest from the dist/bundle layout", () => {
      const root = mkdtempSync(join(tmpdir(), "lewis-version-"));
      try {
        writeFileSync(
          join(root, "package.json"),
          JSON.stringify({ name: "@lewis617/lewis", version: "9.8.7" }),
        );
        const bundleDir = join(root, "dist", "bundle");
        mkdirSync(bundleDir, { recursive: true });

        expect(attributes.resolveServiceVersion(bundleDir)).toBe("9.8.7");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe("repositoryAttributesFromRemote", () => {
    it("should parse a scp-like remote", () => {
      expect(
        attributes.repositoryAttributesFromRemote(
          "git@github.com:acme/lewis.git",
        ),
      ).toEqual({
        "vcs.repository.url.full": "git@github.com:acme/lewis.git",
        "vcs.owner.name": "acme",
        "vcs.repository.name": "lewis",
        "vcs.provider.name": "github",
      });
    });

    it("should keep the whole GitLab namespace as the owner", () => {
      expect(
        attributes.repositoryAttributesFromRemote(
          "https://gitlab.example.com/group/sub/repo.git",
        ),
      ).toMatchObject({
        "vcs.owner.name": "group/sub",
        "vcs.repository.name": "repo",
        "vcs.provider.name": "gitlab",
      });
    });

    it("should strip credentials out of the exported URL", () => {
      const parsed = attributes.repositoryAttributesFromRemote(
        "https://oauth2:glpat-secret@gitlab.example.com/group/repo.git",
      );

      expect(parsed).toMatchObject({
        "vcs.repository.url.full": "https://gitlab.example.com/group/repo.git",
        "vcs.owner.name": "group",
      });
      expect(JSON.stringify(parsed)).not.toContain("glpat-secret");
    });

    it("should report an unknown provider for a self-hosted host", () => {
      expect(
        attributes.repositoryAttributesFromRemote(
          "ssh://git@gitea.corp.com/team/repo.git",
        ),
      ).toMatchObject({ "vcs.provider.name": "unknown" });
    });

    it("should drop the whole group when the remote is unusable", () => {
      expect(attributes.repositoryAttributesFromRemote("")).toBeUndefined();
      expect(
        attributes.repositoryAttributesFromRemote("not a remote"),
      ).toBeUndefined();
      expect(
        attributes.repositoryAttributesFromRemote(
          "git@github.com:only-repo.git",
        ),
      ).toBeUndefined();
    });
  });

  describe("getRepositoryAttributes", () => {
    it("should read the origin remote of the working directory", () => {
      execFileSyncMock.mockReturnValue(
        "git@github.com:acme/lewis.git\n",
      );

      expect(attributes.getRepositoryAttributes("/repo")).toMatchObject({
        "vcs.repository.name": "lewis",
      });
      expect(execFileSyncMock).toHaveBeenCalledWith(
        "git",
        ["remote", "get-url", "origin"],
        expect.objectContaining({ cwd: "/repo" }),
      );
    });

    it("should resolve each working directory once", () => {
      execFileSyncMock.mockReturnValue("git@github.com:o/r.git\n");

      attributes.getRepositoryAttributes("/repo");
      attributes.getRepositoryAttributes("/repo");
      attributes.getRepositoryAttributes("/other");

      expect(execFileSyncMock).toHaveBeenCalledTimes(2);
    });

    it("should return nothing when git fails or there is no origin", () => {
      execFileSyncMock.mockImplementation(() => {
        throw new Error("no such remote 'origin'");
      });

      expect(attributes.getRepositoryAttributes("/repo")).toBeUndefined();
      expect(attributes.getRepositoryAttributes(undefined)).toBeUndefined();
    });
  });

  describe("standardAttributes", () => {
    it("should carry identity, terminal type and the session", () => {
      process.env.TERM_PROGRAM = "iTerm.app";

      expect(
        attributes.standardAttributes({
          sessionId: "session-1",
          workdir: "/repo",
        }),
      ).toEqual({
        "user.id": "anon-id",
        "terminal.type": "iTerm.app",
        "session.id": "session-1",
      });
    });

    it("should leave the repository group out unless it is enabled", () => {
      execFileSyncMock.mockReturnValue("git@github.com:o/r.git\n");

      expect(
        attributes.standardAttributes({
          sessionId: "session-1",
          workdir: "/repo",
        }),
      ).not.toHaveProperty("vcs.repository.name");
      expect(execFileSyncMock).not.toHaveBeenCalled();

      expect(
        attributes.standardAttributes({
          sessionId: "session-1",
          workdir: "/repo",
          includeRepository: true,
        }),
      ).toMatchObject({
        "vcs.repository.name": "r",
        "vcs.provider.name": "github",
      });
    });

    it("should carry no session id when the caller does not know one", () => {
      expect(attributes.standardAttributes({})).not.toHaveProperty(
        "session.id",
      );
    });

    it("should carry the entrypoint the session's creator declared", () => {
      expect(
        attributes.standardAttributes({ entrypoint: "jetbrains" }),
      ).toMatchObject({ "app.entrypoint": "jetbrains" });
    });

    it("should carry no entrypoint when nothing was declared", () => {
      // No placeholder, no guess from the terminal type — the record simply
      // has no entrypoint, and a collector sees it as unattributed.
      expect(attributes.standardAttributes({})).not.toHaveProperty(
        "app.entrypoint",
      );
      expect(
        attributes.standardAttributes({ entrypoint: undefined }),
      ).not.toHaveProperty("app.entrypoint");
    });
  });
});
