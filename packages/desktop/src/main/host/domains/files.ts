/**
 * DesktopHost domain module: files.
 * Split out of desktopHost.ts; methods are mixed into DesktopHost.prototype.
 */
import type { DesktopHost } from "../../desktopHost";
import { shell } from "electron";
import * as fs from "fs";
import * as path from "path";
import { createHash } from "crypto";
import { isBlockedExecutablePath } from "@lewis617/lewis/host";
import { FileTreeEntry } from "../../types/webview";
import { LOCAL_HOST } from "../../sshHosts";
import { parseWslHostId, wslUncPath } from "../../wslHosts";
import { readRemoteFile } from "../../remoteHosts";
import { isPathInside, errorMessage, MissingPathError, isMissingPathError } from "../shared";

const REMOTE_FILE_MAX_LINES = 2000;
const REMOTE_FILE_MAX_BYTES = 2 * 1024 * 1024;

export class FilesDomain {
async handleFileSuggestions(
    this: DesktopHost,
    filterText: string,
    requestId: string,
    paneId?: string,
  ): Promise<void> {
    try {
      // 子代理条目与文件建议同一条回包：`@` 下拉只有一个列表（spec
      // multi-agent/subagent.md「显式子代理调用」）。
      const [suggestions, agents] = await Promise.all([
        this.findWorkspaceFiles(filterText),
        this.getAgentMentionItems(paneId),
      ]);
      this.postMessage({
        command: "fileSuggestionsResponse",
        suggestions: [...agents, ...suggestions],
        filterText,
        requestId,
      });
    } catch (error) {
      console.error("[DesktopHost] 获取文件建议失败:", error);
      this.postMessage({
        command: "fileSuggestionsError",
        error: `获取文件建议失败: ${error}`,
        requestId,
      });
    }
  }

/**
   * `@` 下拉里的子代理条目（spec `multi-agent/subagent.md`「显式子代理调用」）。
   * 名字/描述的过滤在 webview 做，宿主只报「这个会话有哪些子代理」；没有可用
   * 会话就返回空——候选增强不该让文件建议整条失败。
   */
  async getAgentMentionItems(
    this: DesktopHost,
    paneId?: string,
  ): Promise<Record<string, string | boolean>[]> {
    const agent = this.agentForPane(paneId);
    if (!agent) return [];
    try {
      const configurations = await agent.getSubagentConfigurations();
      return (configurations ?? []).map((configuration) => ({
        path: `agent:${configuration.name}`,
        relativePath: "",
        name: configuration.name,
        extension: "",
        icon: "codicon-hubot",
        isDirectory: false,
        agentName: configuration.name,
        agentDescription: configuration.description ?? "",
      }));
    } catch (error) {
      console.error("[DesktopHost] 获取子代理建议失败:", error);
      return [];
    }
  }

async findWorkspaceFiles(
    this: DesktopHost,
    filterText: string,
  ): Promise<Record<string, string | boolean>[]> {
    const host = this.currentHost;
    // Anchor @file search to the session's stable root (initialize-time cwd):
    // bash cd drifts this.workdir via pane focus, but file suggestions belong
    // to the project the session works in — the workspace root, which moves only
    // when the session itself relocates (EnterWorktree / ExitWorktree). Before
    // any agent activation (fresh launch) this.workdir is unset while the webview
    // already treats recents[0] as the effective workdir — mirror that fallback
    // so @file suggestions work before a directory is picked.
    const workdir =
      (this.activeAgent ? this.workspaceRootOf(this.activeAgent) : undefined) ??
      this.workdir ??
      this.configStore.getRecentWorkdirsForHost(host)[0];
    if (!workdir) return [];
    try {
      // Remote workdirs are POSIX paths; path.join/basename on Windows would mangle them.
      const join =
        host === LOCAL_HOST
          ? path.join.bind(path)
          : path.posix.join.bind(path.posix);
      const basename =
        host === LOCAL_HOST
          ? path.basename.bind(path)
          : path.posix.basename.bind(path.posix);
      const result = (await this.utilityClientFor(host).request("searchFiles", {
        query: filterText || "",
        maxResults: 50,
        workdir,
      })) as { files: Array<{ path: string; type: string }> };

      const allItems = result.files.map((item) => {
        const relativePath = item.path;
        const fullPath = join(workdir, relativePath);
        const normalizedPath = relativePath.endsWith("/")
          ? relativePath.slice(0, -1)
          : relativePath;
        const name = basename(normalizedPath);
        const extensionMatch = name.match(/\.([^.]+)$/);
        const extension = extensionMatch ? extensionMatch[1] : "";
        const isDirectory = item.type === "directory";
        return {
          path: fullPath,
          relativePath,
          name,
          extension,
          icon: isDirectory ? "codicon-folder" : "codicon-file",
          isDirectory,
        };
      });

      allItems.sort((a, b) => {
        const aNameMatch = (a.name as string)
          .toLowerCase()
          .startsWith((filterText || "").toLowerCase());
        const bNameMatch = (b.name as string)
          .toLowerCase()
          .startsWith((filterText || "").toLowerCase());
        if (aNameMatch && !bNameMatch) return -1;
        if (!aNameMatch && bNameMatch) return 1;
        if (a.isDirectory && !b.isDirectory) return -1;
        if (!a.isDirectory && b.isDirectory) return 1;
        return (a.name as string).localeCompare(b.name as string);
      });

      return allItems;
    } catch (error) {
      console.error("[DesktopHost] 搜索工作区文件失败:", error);
      return [];
    }
  }

async handleOpenPath(this: DesktopHost, filePath: string, host: string): Promise<void> {
    if (!filePath) return;
    // Executables never reach the OS opener, whoever asks (spec
    // core/send-user-file-tool.md 用户故事「可执行文件不让打开」). The message layer
    // already refuses to route them here, but that entry point is a policy, not a
    // gate — a delivered `.exe` must be unable to launch even if the request
    // arrives anyway.
    if (isBlockedExecutablePath(filePath)) {
      this.pushSystemMessage(`出于安全，不打开可执行文件: ${filePath}`);
      return;
    }
    try {
      let targetPath = filePath;
      if (host !== LOCAL_HOST) {
        // WSL paths map to \\wsl.localhost\<distro>\... so the Windows shell
        // can open them. An SSH host's filesystem is on another machine: no
        // local opener can reach it (follow-up: remote open-in-system).
        const distro = parseWslHostId(host);
        const unc = distro ? wslUncPath(distro, filePath) : null;
        if (!unc) {
          this.pushSystemMessage(
            distro
              ? "Cannot open path: " + filePath
              : "Opening files from SSH hosts is not supported yet",
          );
          return;
        }
        targetPath = unc;
      }
      const err = await shell.openPath(targetPath);
      if (err) {
        this.pushSystemMessage(`打开文件失败: ${err}`);
      }
    } catch (error) {
      this.pushSystemMessage(`打开文件失败: ${error}`);
    }
  }

/**
   * Read a file for the file panel and push desktopFileContent to its pane.
   * Local files are read straight from disk; remote ones over ssh (base64 for
   * images, NUL-detected text otherwise). Failures land in fileView.error and
   * render inside the panel — no chat system message (spec scenarios 14/16).
   */
  async handleFilePanelOpen(
    this: DesktopHost,
    paneId: string,
    filePath: string,
    startLine?: number,
    endLine?: number,
  ): Promise<void> {
    if (!filePath) return;
    const host = this.hostForPane(paneId);
    try {
      const fileView =
        host === LOCAL_HOST
          ? await this.readLocalFileForPanel(paneId, filePath)
          : await this.readRemoteFileForPanel(host, filePath);
      this.postMessage({
        command: "desktopFileContent",
        paneId,
        fileView: { ...fileView, startLine, endLine },
      });
    } catch (error) {
      this.postMessage({
        command: "desktopFileContent",
        paneId,
        // `missing` 是「路径已不在」这一种失败：webview 据此把标签标为不可用
        // 而不是给一条错误横幅（spec 场景 13）。
        fileView: {
          path: filePath,
          host,
          error: error instanceof Error ? error.message : String(error),
          missing: isMissingPathError(error),
        },
      });
    }
  }

/**
   * One level of the file panel's tree (spec desktop-file-panel.md「文件面板
   * 工作区目录树」). The listing itself is the host-agnostic
   * `listDirectoryEntries` RPC: a local pane goes to the local stdio client, a
   * remote pane through that host's daemon tunnel, so both share one
   * implementation of ordering, junk filtering and the per-level cap. Reads
   * (`handleFilePanelOpen`) stay fs/ssh-direct by contrast — a byte stream has
   * no ordering or filtering to agree on.
   *
   * No root containment check here, deliberately: the tree root is chosen
   * host-side (`projectRootForPane`) and this panel can already open any path a
   * message carries, so refusing out-of-root *listings* would add failure modes
   * (symlinked roots, POSIX remote paths through the Windows `path` module)
   * without removing a capability. The webview names a path, never a root.
   */
  async handleFilePanelListDir(
    this: DesktopHost,
    paneId: string,
    dirPath: string,
  ): Promise<void> {
    if (!dirPath) return;
    const host = this.hostForPane(paneId);
    const reply = (payload: {
      entries?: FileTreeEntry[];
      total?: number;
      error?: string;
    }) =>
      this.postMessage({
        command: "desktopDirEntries",
        paneId,
        path: dirPath,
        ...payload,
      });
    try {
      await this.ensureClientFor(host);
      const result = (await this.utilityClientFor(host).request(
        "listDirectoryEntries",
        { dir: dirPath },
      )) as { entries: FileTreeEntry[]; total: number };
      reply({ entries: result.entries, total: result.total });
    } catch (error) {
      reply({ error: error instanceof Error ? error.message : String(error) });
    }
  }

/**
   * Re-host a .html file on the loopback preview server and reply with its
   * URL (spec: desktop-preview.md「本地 HTML 文件预览」). Both local and remote
   * sessions serve the file's own directory as the root, so relative css/js/img
   * references resolve (scenario 1/3): local sessions read that directory off
   * disk, remote sessions pull each requested file over the session's host on
   * demand (no local cache — the page's refresh reloads the latest remote
   * bytes). Errors reply with `error` and the webview falls back to the file
   * panel (scenario 4).
   */
  async handlePreviewFile(
    this: DesktopHost,
    paneId: string,
    filePath: string,
    requestId: string,
  ): Promise<void> {
    const reply = (payload: { url?: string; error?: string }) =>
      this.postMessage({
        command: "desktopPreviewFileResult",
        paneId,
        requestId,
        ...payload,
      });
    if (!filePath || !requestId) return;
    const host = this.hostForPane(paneId);
    try {
      if (host !== LOCAL_HOST)
        throw new Error("HTML preview is not supported on remote hosts yet");
      const stat = await fs.promises.stat(filePath).catch(() => null);
      if (!stat || !stat.isFile()) throw new Error(`文件不存在：${filePath}`);
      const url = await this.htmlPreviewServer.acquire(
        paneId,
        path.dirname(filePath),
        filePath,
        filePath,
      );
      reply({ url });
    } catch (error) {
      reply({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

/**
   * The preview pane's source view (spec desktop-preview.md「HTML 预览的源码
   * 视图」). Deliberately the file panel's own readers, not a second
   * implementation: a local pane reads fs, a remote pane goes through that
   * session's host, and the 2 MB / 2000-line cap is the same one the panel uses —
   * so the code the user reads next to the rendered page is the same code the
   * file panel shows. Images/binaries come back from those readers without a
   * `content` field; that becomes an error the pane can render.
   */
  async handlePreviewSourceFile(
    this: DesktopHost,
    paneId: string,
    filePath: string,
    requestId: string,
  ): Promise<void> {
    const reply = (payload: {
      content?: string;
      truncated?: boolean;
      error?: string;
    }) =>
      this.postMessage({
        command: "desktopPreviewSourceResult",
        paneId,
        requestId,
        path: filePath,
        ...payload,
      });
    if (!filePath || !requestId) return;
    const host = this.hostForPane(paneId);
    try {
      const view =
        host === LOCAL_HOST
          ? await this.readLocalFileForPanel(paneId, filePath)
          : await this.readRemoteFileForPanel(host, filePath);
      if (typeof view.content !== "string") {
        throw new Error(
          typeof view.error === "string"
            ? view.error
            : "该文件没有可显示的文本",
        );
      }
      reply({ content: view.content, truncated: view.truncated === true });
    } catch (error) {
      reply({ error: error instanceof Error ? error.message : String(error) });
    }
  }

/**
   * The directory the file panel treats as the session's workdir — what
   * "inside the workdir" means for in-panel editing (spec
   * desktop-file-panel.md「文件面板内编辑与保存」 scenario 1/2). This is the
   * directory the user is looking at (`currentWorkdir`, which follows a bash
   * `cd`), not `projectRootForPane`'s stable project root.
   */
  currentWorkdirForPane(this: DesktopHost, paneId?: string): string | undefined {
    const agent = this.agentForPane(paneId);
    return (agent ? agent.currentWorkdir : undefined) ?? this.workdir;
  }

/** Local read: image → base64; text → first 2MB / 2000 lines, NUL-detected. */
  async readLocalFileForPanel(
    this: DesktopHost,
    paneId: string,
    filePath: string,
  ): Promise<Record<string, unknown>> {
    const stat = await fs.promises.stat(filePath).catch(() => null);
    if (!stat) throw new MissingPathError(`文件不存在：${filePath}`);
    if (stat.isDirectory()) throw new Error("无法在面板中显示目录");

    const ext = path.extname(filePath).toLowerCase().replace(/^\./, "");
    if (this.FILE_PANEL_IMAGE_EXTS.has(ext)) {
      const data = await fs.promises.readFile(filePath);
      const mime = this.IMAGE_MIME_BY_EXT[ext] ?? "application/octet-stream";
      return {
        path: filePath,
        host: LOCAL_HOST,
        imageBase64: `data:${mime};base64,${data.toString("base64")}`,
      };
    }

    // +1 byte probes whether the file exceeds the cap without a second stat.
    const readLen = REMOTE_FILE_MAX_BYTES + 1;
    const buf = Buffer.alloc(readLen);
    const handle = await fs.promises.open(filePath, "r");
    let bytesRead: number;
    try {
      ({ bytesRead } = await handle.read(buf, 0, readLen, 0));
    } finally {
      await handle.close();
    }
    if (buf.subarray(0, Math.min(bytesRead, 8192)).includes(0)) {
      return {
        path: filePath,
        host: LOCAL_HOST,
        error: "二进制文件无法在面板中显示",
      };
    }
    const rawContent = buf
      .subarray(0, Math.min(bytesRead, REMOTE_FILE_MAX_BYTES))
      .toString("utf8");
    const allLines = rawContent.split("\n");
    const tooManyLines = allLines.length > REMOTE_FILE_MAX_LINES;
    const truncated = bytesRead > REMOTE_FILE_MAX_BYTES || tooManyLines;
    // Editable in the panel only when the panel holds the WHOLE file *and* the
    // path sits inside the session workdir — writing back a truncated read
    // would destroy the rest of the file (spec desktop-file-panel.md
    // 「文件面板内编辑与保存」 scenario 1/2).
    const wholeFile = !truncated && bytesRead > 0;
    const contentHash = wholeFile
      ? createHash("sha256").update(buf.subarray(0, bytesRead)).digest("hex")
      : undefined;
    const editable =
      contentHash !== undefined &&
      (await this.isInsidePaneWorkdir(paneId, filePath));
    return {
      path: filePath,
      host: LOCAL_HOST,
      content: tooManyLines
        ? allLines.slice(0, REMOTE_FILE_MAX_LINES).join("\n")
        : rawContent,
      truncated,
      // Total line count is exact only when the whole file was read (≤ cap).
      totalLines:
        bytesRead <= REMOTE_FILE_MAX_BYTES
          ? allLines.length - (rawContent.endsWith("\n") ? 1 : 0)
          : undefined,
      contentHash,
      editable,
    };
  }

  /**
   * Remote read for the file panel / preview source: text (capped to 2 MB /
   * 2000 lines), images as data URLs, binaries flagged. Read-only: remote
   * files are never editable in the panel.
   */
  async readRemoteFileForPanel(
    this: DesktopHost,
    host: string,
    filePath: string,
  ): Promise<Record<string, unknown>> {
    const result = await readRemoteFile(host, filePath);
    if (result.type === "image") {
      return { path: filePath, host, imageBase64: result.imageBase64 };
    }
    if (result.type === "binary") {
      return {
        path: filePath,
        host,
        error: "Binary files cannot be displayed in the panel",
      };
    }
    return {
      path: filePath,
      host,
      content: Buffer.from(result.contentBase64 ?? "", "base64").toString("utf8"),
      truncated: result.truncated === true,
      totalLines: result.totalLines,
      editable: false,
    };
  }

/** Path containment check for in-panel writes: the resolved path (symlinks
   *  followed, same as the save side) must live under the pane's workdir. Both
   *  ends compare realpaths so a symlink inside the workdir pointing elsewhere
   *  never gets an edit affordance it cannot use. */
  async isInsidePaneWorkdir(
    this: DesktopHost,
    paneId: string,
    filePath: string,
  ): Promise<boolean> {
    const workdir = this.currentWorkdirForPane(paneId);
    if (!workdir) return false;
    const realWorkdir = await fs.promises
      .realpath(workdir)
      .catch(() => path.resolve(workdir));
    const realTarget = await fs.promises.realpath(filePath).catch(() => null);
    return realTarget !== null && isPathInside(realTarget, realWorkdir);
  }

/**
   * Save a file-panel draft (spec desktop-file-panel.md「文件面板内编辑与保存」).
   *
   * Local sessions only — a remote session's panel stays read-only, so a save
   * arriving from there is a stale UI, not an error the user caused. The write
   * is guarded by the session workdir and by the sha256 the panel read: if the
   * disk copy moved on (agent write/edit, external save), nothing is written and
   * the user gets to choose overwrite vs reload.
   */
  async handleFilePanelSave(
    this: DesktopHost,
    paneId: string,
    filePath: string,
    content: string,
    contentHash: string,
    requestId: string,
  ): Promise<void> {
    const reply = (
      status: "saved" | "conflict" | "denied" | "error",
      extra: { message?: string; contentHash?: string } = {},
    ) =>
      this.postMessage({
        command: "desktopFileSaveResult",
        paneId,
        requestId,
        status,
        ...extra,
      });

    if (!filePath || contentHash === undefined) {
      reply("denied", { message: "该文件不支持在面板内编辑" });
      return;
    }
    if (this.hostForPane(paneId) !== LOCAL_HOST) {
      reply("denied", { message: "远端会话的文件不能在面板内保存" });
      return;
    }
    const workdir = this.currentWorkdirForPane(paneId);
    if (!workdir) {
      reply("denied", { message: "当前会话没有工作目录，无法保存文件" });
      return;
    }
    if (Buffer.byteLength(content, "utf8") > REMOTE_FILE_MAX_BYTES) {
      reply("error", { message: "文件内容超过 2MB，无法在面板内保存" });
      return;
    }

    // realpath on both sides: a symlink inside the workdir must not become a
    // write path to somewhere else.
    const realWorkdir = await fs.promises
      .realpath(workdir)
      .catch(() => path.resolve(workdir));
    const target = await fs.promises.realpath(filePath).catch(() => null);
    if (!target) {
      reply("conflict", { message: "文件已被删除，无法保存" });
      return;
    }
    if (!isPathInside(target, realWorkdir)) {
      reply("denied", { message: "该文件在会话工作目录之外，不能保存" });
      return;
    }

    let current: Buffer;
    try {
      current = await fs.promises.readFile(target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      reply(code === "ENOENT" ? "conflict" : "error", {
        message:
          code === "ENOENT"
            ? "文件已被删除，无法保存"
            : `读取文件失败：${errorMessage(error)}`,
      });
      return;
    }
    const diskHash = createHash("sha256").update(current).digest("hex");
    if (diskHash !== contentHash) {
      reply("conflict", {
        message: "文件已在磁盘上更新",
        contentHash: diskHash,
      });
      return;
    }

    try {
      const mode = (await fs.promises.stat(target)).mode;
      // Same-directory temp + rename: a crash mid-write can't leave a torn file.
      const tmp = path.join(
        path.dirname(target),
        `.${path.basename(target)}.lewis-save-${process.pid}-${Date.now()}`,
      );
      try {
        await fs.promises.writeFile(tmp, content, { encoding: "utf8" });
        await fs.promises.chmod(tmp, mode).catch(() => {});
        await fs.promises.rename(tmp, target);
      } catch (error) {
        await fs.promises.unlink(tmp).catch(() => {});
        throw error;
      }
      reply("saved", {
        contentHash: createHash("sha256")
          .update(Buffer.from(content, "utf8"))
          .digest("hex"),
      });
    } catch (error) {
      reply("error", { message: `保存失败：${errorMessage(error)}` });
    }
  }

async handleSlashCommandsRequest(
    this: DesktopHost,
    filterText: string,
    paneId?: string,
  ): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    try {
      const agent = this.agentForPane(pid);
      // 宿主本地命令不在这里维护：服务端（packages/cli 的 hostSlashCommands）
      // 有一张按入口过滤的表，`desktop` 就是本入口的标识（spec
      // ui/slash-commands.md「弹窗里的宿主命令只有一份表」）。
      const allCommands = agent ? await agent.getSlashCommands("desktop") : [];

      let filteredCommands = allCommands;
      if (filterText && filterText.trim().length > 0) {
        const filter = filterText.toLowerCase();
        filteredCommands = allCommands.filter(
          (command) =>
            command.id.toLowerCase().includes(filter) ||
            command.name.toLowerCase().includes(filter),
        );
      }
      const commands = filteredCommands.map((command) => ({
        id: command.id,
        name: command.name,
        description: command.description,
        // Keep the skill source tag (技能命令 → popup 来源标签), if any.
        ...(command.skillSource ? { skillSource: command.skillSource } : {}),
        // 宿主本地命令的选中即执行也由服务端下发（同一个字段，webview 不再
        // 自带命令名名单）。
        ...(command.runOnSelect ? { runOnSelect: true } : {}),
        // 参数提示：命令插进输入框后画在命令后面的灰字（作者在 frontmatter 里
        // 写的 `argument-hint`，宿主本地命令由服务端那张表给）。
        ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
      }));
      this.postMessage({
        command: "slashCommandsResponse",
        paneId: pid,
        commands,
      });
    } catch (error) {
      console.error("[DesktopHost] 获取指令失败:", error);
      this.postMessage({
        command: "slashCommandsError",
        paneId: pid,
        error: `获取指令失败: ${error}`,
      });
    }
  }

/**
   * /plan command (spec plan-mode.md):
   * - Outside plan mode: switch to plan mode; with a description (and not the
   *   removed `/plan open`), immediately start the plan query.
   * - Inside plan mode: fetch the current plan file via the stdio getPlanFile
   *   RPC and push its contents to the shared Plan pane.
   */
  async handlePlanCommand(
    this: DesktopHost,
    args?: string,
    paneId?: string,
  ): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    if (!agent) return;

    const description = args?.trim() ?? "";
    const wantsOpen = description.split(/\s+/)[0] === "open";
    try {
      if (agent.permissionMode !== "plan") {
        await agent.setPermissionMode("plan");
        if (description && !wantsOpen) {
          await agent.sendMessage(description);
          return;
        }
        // Bare /plan outside plan mode: mode switched; the Plan pane opens on
        // its own once ExitPlanMode delivers content via showConfirmation.
        this.showToast({ message: "已启用规划模式", type: "success" });
        return;
      }

      // Already in plan mode — display the current plan file contents.
      const planFile = await agent.getPlanFile();
      if (planFile?.content) {
        this.postMessage({
          command: "planContent",
          paneId: pid,
          content: planFile.content,
        });
      }
    } catch (error) {
      console.error("[DesktopHost] /plan 处理失败:", error);
      this.showToast({
        message: `执行 /plan 失败: ${error instanceof Error ? error.message : String(error)}`,
        type: "error",
      });
    }
  }

/**
   * Hand an MCP authorization page to the system browser (spec ecosystem/mcp.md
   * 场景 37).
   *
   * S1 only supports local sessions and opens the loopback URL unchanged; S5
   * remote hosts will add callback-port forwarding before opening. The URL is
   * opened unchanged: the loopback port is part of what the authorization
   * server registered and what the callback server checks its Host header
   * against.
   */
  async openMcpAuthorizationUrl(
    this: DesktopHost,
    _paneId: string | undefined,
    url: string,
    _serverName: string | undefined,
  ): Promise<void> {
    try {
      await shell.openExternal(url);
    } catch (error) {
      this.reportExternalOpenFailure(error);
    }
  }
}
