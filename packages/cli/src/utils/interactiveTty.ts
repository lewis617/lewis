/**
 * 「这一次运行有一个交互终端在看着 stdout 吗」的共用判据。
 *
 * 终端系统通知（utils/terminalNotify.ts）与终端标题（utils/terminalTitle.ts）写
 * 的都是零宽转义序列：有终端时它们是隐形的状态信号，没有终端时它们只会变成脏
 * 字节。所以两处共用同一个判定，而不是各写一份：
 *
 *  - stdout 不是 TTY（管道 / 重定向 / CI）：没有终端在看，一律不写；
 *  - `-p` / `--print`：stdout 属于结构化输出（print 层还有把非 JSON 行转去
 *    stderr 的守卫）；
 *  - `--daemon`：常驻进程，没有终端在看着它。
 */

/** print 模式与 daemon 进程的开关：这两种形态下 stdout 不属于交互 UI。 */
function isNonInteractiveArg(arg: string): boolean {
  return (
    arg === "-p" ||
    arg === "--print" ||
    arg.startsWith("--print=") ||
    arg === "--daemon" ||
    arg.startsWith("--daemon=")
  );
}

/** 这一次调用该不该闭嘴（false = 可以往 stdout 写终端控制序列）。 */
export function interactiveStdoutAvailable(
  options: {
    isTTY?: boolean;
    argv?: readonly string[];
  } = {},
): boolean {
  const isTTY = options.isTTY ?? process.stdout.isTTY === true;
  if (!isTTY) return false;
  const argv = options.argv ?? process.argv;
  return !argv.some(isNonInteractiveArg);
}
