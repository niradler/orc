export function readOnlyShell(command: string): boolean {
  const rules: Record<string, { letters?: string; options?: string[] }> = {
    basename: {},
    cat: {},
    cd: {},
    cmp: {},
    comm: {},
    cut: {},
    date: { letters: "s", options: ["--set"] },
    df: {},
    diff: {},
    dirname: {},
    du: {},
    echo: {},
    egrep: {},
    false: {},
    fd: { letters: "xX", options: ["--exec", "--exec-batch"] },
    fgrep: {},
    file: { letters: "C", options: ["--compile"] },
    find: {
      options: [
        "-delete",
        "-exec",
        "-execdir",
        "-fls",
        "-fprint",
        "-fprint0",
        "-fprintf",
        "-ok",
        "-okdir",
      ],
    },
    git: {},
    grep: {},
    head: {},
    id: {},
    jq: {},
    ls: {},
    nl: {},
    printenv: {},
    printf: {},
    ps: {},
    pwd: {},
    readlink: {},
    realpath: {},
    rg: { options: ["--hostname-bin", "--pre"] },
    sed: { letters: "ief", options: ["--expression", "--file", "--in-place"] },
    sort: { letters: "o", options: ["--compress-program", "--output"] },
    stat: {},
    tail: {},
    test: {},
    tr: {},
    tree: { letters: "oR" },
    true: {},
    type: {},
    uname: {},
    uniq: {},
    wc: {},
    which: {},
    whoami: {},
    xargs: {},
  };
  const banned = (args: string[], letters = "", options: string[] = []) =>
    args.some((arg) => {
      const name = arg.split("=")[0] ?? arg;
      return (
        (/^-[^-]/.test(arg) && [...letters].some((letter) => arg.includes(letter))) ||
        options.some(
          (option) =>
            option === name ||
            (name.startsWith("--") && name.length > 2 && option.startsWith(name)),
        )
      );
    });
  const listing = (flags: string[], allowed: RegExp, listMode: RegExp) =>
    flags.every(
      (flag) =>
        allowed.test(flag) ||
        (!flag.startsWith("-") && flags.some((other) => listMode.test(other))),
    );
  const git = (args: string[]): boolean => {
    let rest = args;
    while (rest[0] === "--no-pager" || rest[0] === "-P" || rest[0] === "-C")
      rest = rest.slice(rest[0] === "-C" ? 2 : 1);
    const [sub, ...flags] = rest;
    if (banned(flags, sub === "grep" ? "O" : "", ["--open-files-in-pager", "--output"]))
      return false;
    switch (sub) {
      case "annotate":
      case "blame":
      case "cat-file":
      case "count-objects":
      case "describe":
      case "diff":
      case "grep":
      case "log":
      case "ls-files":
      case "ls-tree":
      case "merge-base":
      case "name-rev":
      case "rev-list":
      case "rev-parse":
      case "shortlog":
      case "show":
      case "show-ref":
      case "status":
      case "whatchanged":
        return true;
      case "branch":
        return listing(
          flags,
          /^(-[arvl]+|--(all|remotes|verbose|list|show-current|no-color|color|sort|format|contains|no-contains|merged|no-merged|points-at|column|no-column|ignore-case)(=.*)?)$/,
          /^(-[arv]*l[arv]*|--(list|contains|no-contains|merged|no-merged|points-at)(=.*)?)$/,
        );
      case "tag":
        return listing(
          flags,
          /^(-l|-n\d*|--(list|sort|format|contains|no-contains|merged|no-merged|points-at|column|no-column|ignore-case)(=.*)?)$/,
          /^(-l|--(list|contains|no-contains|merged|no-merged|points-at)(=.*)?)$/,
        );
      case "config":
        return (
          flags[0] === "get" ||
          flags[0] === "list" ||
          listing(
            flags,
            /^(-l|-z|--(get|get-all|get-regexp|list|global|local|system|show-origin|show-scope|name-only|null))$/,
            /^(-l|--(get|get-all|get-regexp|list))$/,
          )
        );
      case "remote":
        return (
          flags.length === 0 ||
          (flags.length === 1 && ["-v", "--verbose"].includes(flags[0] ?? "")) ||
          ["show", "get-url"].includes(flags[0] ?? "")
        );
      case "reflog":
        return flags[0] === "show" || flags.every((flag) => flag.startsWith("-"));
      case "stash":
        return ["list", "show"].includes(flags[0] ?? "");
      case "worktree":
        return flags[0] === "list";
      default:
        return false;
    }
  };
  const allowed = (words: string[]): boolean => {
    const [program = "", ...args] = words;
    const rule = rules[program];
    if (!Object.hasOwn(rules, program) || !rule || banned(args, rule.letters, rule.options))
      return false;
    if (program === "git") return git(args);
    if (program === "sed")
      return /^[\d,$;pd\s]+$/.test(args.find((arg) => !arg.startsWith("-")) ?? "");
    if (program === "uniq") return args.filter((arg) => !arg.startsWith("-")).length <= 1;
    if (program === "xargs") {
      let rest = args;
      while (rest[0] && /^(-0|-r|--null|--no-run-if-empty|-n\d*)$/.test(rest[0]))
        rest = rest.slice(rest[0] === "-n" ? 2 : 1);
      return rest.length > 0 && allowed(rest);
    }
    return true;
  };
  const segments: string[][] = [[]];
  const globbed = new Set<number>();
  let word: string | undefined;
  let quote: string | undefined;
  const end = () => {
    if (word !== undefined) segments[segments.length - 1]?.push(word);
    word = undefined;
  };
  const text = command.trim();
  for (let i = 0; i < text.length; i++) {
    const char = text[i] ?? "";
    if (quote === "'") {
      if (char === "'") quote = undefined;
      else word += char;
    } else if (quote === '"') {
      if (char === '"') quote = undefined;
      else if (char === "$" || char === "`") return false;
      else if (char === "\\" && '"\\\n'.includes(text[i + 1] ?? "x")) word = `${word}${text[++i]}`;
      else word += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      word ??= "";
    } else if (char === "\\") {
      if (i + 1 >= text.length) return false;
      if (text[i + 1] !== "\n") word = (word ?? "") + text[i + 1];
      i++;
    } else if (char === " " || char === "\t") {
      end();
    } else if (
      char === ";" ||
      char === "\n" ||
      char === "|" ||
      (char === "&" && text[i + 1] === "&")
    ) {
      if (char === "|" && text[i + 1] === "&") return false;
      if ((char === "|" || char === "&") && text[i + 1] === char) i++;
      end();
      segments.push([]);
    } else if (char === ">" || (char === "&" && text[i + 1] === ">")) {
      if (word !== undefined && /^\d+$/.test(word)) word = undefined;
      end();
      const redirect = /^&?>>?(&\d+|\s*\/dev\/null)(?=[\s;|&]|$)/.exec(text.slice(i));
      if (!redirect) return false;
      i += redirect[0].length - 1;
    } else if ("*?[".includes(char)) {
      globbed.add(segments.length - 1);
      word = (word ?? "") + char;
    } else if ("$`()<{}#&".includes(char)) {
      return false;
    } else {
      word = (word ?? "") + char;
    }
  }
  if (quote) return false;
  end();
  return segments.every(
    ([program = "", ...args], index) =>
      allowed([program, ...args]) &&
      (!globbed.has(index) ||
        (Object.keys(rules[program] ?? {}).length === 0 &&
          !["git", "sed", "uniq", "xargs"].includes(program))),
  );
}
