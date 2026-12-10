// 硬黑名单:任何模式(含 yolo)都要人工确认、且只能"仅本次"允许的少数灾难操作。
// 只看命令位置(每段 argv),引号字符串与 heredoc 正文是数据,不参与判定——commit message、
// 文档内容、脚本里的字符串写了 rm -rf / 不会误拦。
// 刻意不追变形绕过(变量间接、python 删目录、base64|sh):正则追不完,那是沙箱的职责。

export interface Segment {
  argv: string[];
  redirects: string[]; // 重定向目标(> >> < 之后的词)
  pipeTo: boolean; // 本段输出经 | 喂给下一段
}

// 引号/heredoc 感知的轻量切分:; && || | & 换行 ( ) $( ` 都切段;只解析到"词",不做变量展开。
export function splitShell(src: string): Segment[] {
  const segs: Segment[] = [];
  let argv: string[] = [];
  let redirects: string[] = [];
  let word: string | null = null;
  let redirectNext = false;
  const heredocs: { delim: string; strip: boolean }[] = [];
  let heredocNext: boolean | null = null; // 下一个词是 heredoc 定界符(值=是否 <<-)

  const endWord = () => {
    if (word === null) return;
    if (heredocNext !== null) { heredocs.push({ delim: word, strip: heredocNext }); heredocNext = null; }
    else if (redirectNext) { redirects.push(word); redirectNext = false; }
    else argv.push(word);
    word = null;
  };
  const endSeg = (pipeTo = false) => {
    endWord();
    if (argv.length || redirects.length) segs.push({ argv, redirects, pipeTo });
    argv = []; redirects = [];
  };

  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    const two = src.slice(i, i + 2);
    if (ch === "'") {
      const end = src.indexOf("'", i + 1);
      const stop = end === -1 ? src.length : end;
      word = (word ?? "") + src.slice(i + 1, stop);
      i = stop + 1; continue;
    }
    if (ch === '"') {
      let j = i + 1; let s = "";
      while (j < src.length && src[j] !== '"') {
        if (src[j] === "\\" && j + 1 < src.length) { s += src[j + 1]; j += 2; continue; }
        s += src[j]; j++;
      }
      word = (word ?? "") + s;
      i = j + 1; continue;
    }
    if (ch === "\\") {
      if (src[i + 1] === "\n") { i += 2; continue; }
      word = (word ?? "") + (src[i + 1] ?? ""); i += 2; continue;
    }
    if (ch === "#" && word === null) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "\n") {
      endSeg();
      i++;
      // 跳过排队的 heredoc 正文
      for (const h of heredocs.splice(0)) {
        while (i < src.length) {
          const nl = src.indexOf("\n", i);
          const line = src.slice(i, nl === -1 ? src.length : nl);
          i = nl === -1 ? src.length : nl + 1;
          if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) break;
        }
      }
      continue;
    }
    if (ch === " " || ch === "\t") { endWord(); i++; continue; }
    if (two === "$(") { endSeg(); i += 2; continue; }
    if (two === "&&" || two === "||" || two === ";;") { endSeg(); i += 2; continue; }
    if (two === "|&") { endSeg(true); i += 2; continue; }
    if (two === "&>") { endWord(); i += 2; if (src[i] === ">") i++; redirectNext = true; continue; }
    if (ch === "|") { endSeg(true); i++; continue; }
    if (ch === ";" || ch === "&" || ch === "(" || ch === ")" || ch === "`" || ch === "{" && word === null || ch === "}" && word === null) {
      endSeg(); i++; continue;
    }
    if (src.startsWith("<<<", i)) { endWord(); redirectNext = true; i += 3; continue; }
    if (two === "<<") {
      endWord();
      const strip = src[i + 2] === "-";
      heredocNext = strip; i += strip ? 3 : 2; continue;
    }
    if (ch === ">" || ch === "<") {
      // 2>、&> 这类 fd 前缀不是词
      if (word !== null && /^\d+$/.test(word)) word = null;
      endWord();
      i++;
      if (src[i] === ">" || src[i] === "|") i++;
      if (src[i] === "&") { redirects.push("&" + (src.slice(i + 1).match(/^\d+|^-/)?.[0] ?? "")); i += 1 + (src.slice(i + 1).match(/^\d+|^-/)?.[0].length ?? 0); continue; }
      redirectNext = true; continue;
    }
    word = (word ?? "") + ch; i++;
  }
  endSeg();
  return segs;
}

// 剥掉不改变"实际执行哪个程序"的前缀:VAR=x、sudo/nohup/time/exec/env/nice/timeout 等。
function realArgv(argv: string[]): string[] {
  let a = argv.slice();
  for (;;) {
    while (a[0] && /^[A-Za-z_]\w*=/.test(a[0])) a = a.slice(1);
    const head = (a[0] ?? "").replace(/^.*\//, "");
    if (["sudo", "doas", "nohup", "time", "exec", "command", "builtin", "env", "nice", "xargs"].includes(head)) {
      a = a.slice(1);
      while (a[0]?.startsWith("-")) a = a.slice(1 + (/^-[nu]$/.test(a[0]) ? 1 : 0));
      continue;
    }
    if (head === "timeout") { a = a.slice(1); while (a[0]?.startsWith("-")) a = a.slice(1); a = a.slice(1); continue; }
    return a;
  }
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const INTERPRETERS = new Set([...SHELLS, "python", "python3", "perl", "ruby", "node"]);
const SYSTEM_DIRS = new Set([
  "/", "~", "$HOME", "${HOME}",
  "/home", "/root", "/etc", "/usr", "/var", "/bin", "/sbin", "/boot", "/lib", "/opt", "/private",
  "/System", "/Users", "/Library", "/Applications",
]);
const RAW_DISK = /^\/dev\/(sd|hd|vd|xvd|nvme|mmcblk|disk|rdisk)\w*$/;

function normTarget(t: string): string {
  const s = t.replace(/\/\*$/, "").replace(/\/+$/, "");
  return s === "" ? "/" : s;
}

// 解释器是否把 stdin 当代码执行:带 -c/-e 内联脚本或脚本文件参数时,管道进来的只是数据
// (如 curl … | node -e '解析 JSON'),不算"下载即执行";显式 - / -s 仍是读 stdin 执行。
function readsCodeFromStdin(args: string[]): boolean {
  for (const x of args) {
    if (x === "-" || x === "-s") return true;
    if (/^-[a-zA-Z]*[ce]$/.test(x) || x === "--eval") return false;
    if (!x.startsWith("-")) return false;
  }
  return true;
}

function segmentReason(seg: Segment, next: Segment | undefined): string | null {
  const a = realArgv(seg.argv);
  const prog = (a[0] ?? "").replace(/^.*\//, "");
  const args = a.slice(1);
  for (const r of seg.redirects) if (RAW_DISK.test(r)) return "重定向写入裸磁盘设备";
  if (prog === "rm") {
    const recursive = args.some((x) => /^-[a-zA-Z]*[rR]/.test(x) || x === "--recursive");
    if (recursive && args.some((x) => !x.startsWith("-") && SYSTEM_DIRS.has(normTarget(x)))) return "递归删除根/家/系统目录";
  }
  if (/^mkfs(\.\w+)?$/.test(prog)) return "格式化文件系统";
  if (prog === "dd" && args.some((x) => x.startsWith("of=") && RAW_DISK.test(x.slice(3)))) return "dd 写入裸磁盘设备";
  if (["shutdown", "reboot", "halt", "poweroff"].includes(prog)) return "关机/重启";
  if (prog === "systemctl" && /^(poweroff|reboot|halt)$/.test(args[0] ?? "")) return "关机/重启";
  if (prog === "git" && args[0] === "push" && args.some((x) => x === "-f" || x === "--force")) return "git 强制推送(覆盖远端历史)";
  if ((prog === "curl" || prog === "wget") && seg.pipeTo && next) {
    const na = realArgv(next.argv);
    const n = (na[0] ?? "").replace(/^.*\//, "");
    if (INTERPRETERS.has(n) && readsCodeFromStdin(na.slice(1))) return "下载内容直接交给解释器执行";
  }
  return null;
}

export function hardlineReason(command: string, depth = 0): string | null {
  if (typeof command !== "string" || !command.trim() || depth > 3) return null;
  if (/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(command)) return "fork bomb";
  const segs = splitShell(command);
  for (let k = 0; k < segs.length; k++) {
    const r = segmentReason(segs[k]!, segs[k + 1]);
    if (r) return r;
    // sh -c '<载荷>' / eval '<载荷>':载荷本身是命令,递归判定
    const a = realArgv(segs[k]!.argv);
    const prog = (a[0] ?? "").replace(/^.*\//, "");
    let payload: string | undefined;
    if (SHELLS.has(prog)) {
      const ci = a.findIndex((x, idx) => idx > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(x));
      if (ci > 0) payload = a[ci + 1];
    } else if (prog === "eval") payload = a.slice(1).join(" ");
    if (payload) {
      const pr = hardlineReason(payload, depth + 1);
      if (pr) return pr;
    }
  }
  return null;
}
