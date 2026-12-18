import { expect, test } from "bun:test";
import { attachTerminalTextInput, controlCode, textDelta } from "../../src/lib/terminal-input";

type Textarea = EventTarget & {
  value: string;
  selectionStart: number;
  inputMode: string;
  style: Record<string, string>;
};

function setup() {
  const textarea = Object.assign(new EventTarget(), {
    value: "",
    selectionStart: 0,
    inputMode: "",
    enterKeyHint: "",
    style: {},
    setAttribute: () => {},
  }) as Textarea;
  const sent: string[] = [];
  const input = attachTerminalTextInput(
    { querySelector: () => textarea } as unknown as HTMLElement,
    (data) => sent.push(data),
  );
  if (!input) throw new Error("No terminal input");
  const fire = (type: string, props: Record<string, unknown> = {}) => {
    const event = Object.assign(new Event(type, { cancelable: true }), props);
    textarea.dispatchEvent(event);
    return event;
  };
  // A native edit: beforeinput, then (unless cancelled) the textarea changes and input fires.
  const edit = (
    inputType: string,
    value: string,
    props: { data?: string | null; isComposing?: boolean } = {},
  ) => {
    const before = fire("beforeinput", { inputType, isComposing: false, data: null, ...props });
    if (before.defaultPrevented) return;
    textarea.value = value;
    textarea.selectionStart = value.length;
    fire("input", { inputType, isComposing: false, ...props });
  };
  // A keydown that ghostty, listening further up, either sent (preventing default) or ignored.
  const ghosttyKey = (props: { key: string; keyCode: number }, handled: boolean) => {
    const event = fire("keydown", { isComposing: false, ...props });
    if (handled) event.preventDefault();
  };
  return { textarea, input, sent, fire, edit, ghosttyKey, typed: () => sent.join("") };
}

test("textDelta types additions and erases replaced text", () => {
  expect(textDelta("", "go")).toBe("go");
  expect(textDelta("go", "go ")).toBe(" ");
  expect(textDelta("teh", "the")).toBe("\x7f\x7fhe");
  expect(textDelta("a😀", "a")).toBe("\x7f");
  expect(textDelta("", "a\nb")).toBe("a\rb");
});

test("Gboard composition sends each letter as it is typed and the word once", () => {
  const { fire, edit, sent, typed } = setup();
  fire("compositionstart");
  edit("insertCompositionText", "g", { data: "g", isComposing: true });
  expect(typed()).toBe("g");
  edit("insertCompositionText", "go", { data: "go", isComposing: true });
  expect(typed()).toBe("go");
  fire("compositionend", { data: "go" });
  edit("insertText", "go ", { data: " " });
  expect(typed()).toBe("go ");
  expect(sent).toEqual(["g", "o", " "]);
});

test("compositionend reaches ghostty without the word, so it is not sent again", () => {
  const { fire } = setup();
  fire("compositionstart");
  const end = fire("compositionend", { data: "go" }) as Event & { data: string };
  expect(end.data).toBe("");
});

test("autocorrect replacing a committed word erases and retypes only the change", () => {
  const { fire, edit, typed } = setup();
  fire("compositionstart");
  edit("insertCompositionText", "teh", { isComposing: true });
  fire("compositionend");
  edit("insertReplacementText", "the", { data: "the" });
  expect(typed()).toBe("teh\x7f\x7fhe");
});

test("backspace inside a composition erases one character", () => {
  const { fire, edit, typed } = setup();
  fire("compositionstart");
  edit("insertCompositionText", "go", { isComposing: true });
  edit("deleteContentBackward", "g", { isComposing: true });
  expect(typed()).toBe("go\x7f");
});

test("backspace on an empty textarea still reaches the shell", () => {
  const { edit, typed } = setup();
  edit("deleteContentBackward", "");
  expect(typed()).toBe("\x7f");
});

test("enter sends a carriage return and starts a fresh line", () => {
  const { textarea, edit, typed } = setup();
  edit("insertText", "ls", { data: "ls" });
  edit("insertLineBreak", "ls\n");
  expect(typed()).toBe("ls\r");
  expect(textarea.value).toBe("");
  edit("insertText", "x", { data: "x" });
  expect(typed()).toBe("ls\rx");
});

test("a character ghostty typed from keydown is not inserted again", () => {
  const { ghosttyKey, edit, typed } = setup();
  ghosttyKey({ key: "a", keyCode: 65 }, true);
  edit("insertText", "a", { data: "a" });
  expect(typed()).toBe("");
});

test("enter and backspace ghostty sent from keydown are not sent again", () => {
  const { ghosttyKey, edit, typed } = setup();
  ghosttyKey({ key: "Enter", keyCode: 13 }, true);
  edit("insertLineBreak", "\n");
  ghosttyKey({ key: "Backspace", keyCode: 8 }, true);
  edit("deleteContentBackward", "");
  expect(typed()).toBe("");
});

test("soft keyboard enter and backspace ghostty could not map still reach the shell", () => {
  // Gboard reports Enter as key "Enter", keyCode 13 with an empty code, which ghostty ignores.
  const { ghosttyKey, edit, typed } = setup();
  edit("insertText", "ls", { data: "ls" });
  ghosttyKey({ key: "Backspace", keyCode: 8 }, false);
  edit("deleteContentBackward", "l");
  ghosttyKey({ key: "Enter", keyCode: 13 }, false);
  edit("insertLineBreak", "l\n");
  expect(typed()).toBe("ls\x7f\r");
});

test("enter during a composition submits the line once", () => {
  const { fire, edit, typed } = setup();
  fire("compositionstart");
  edit("insertCompositionText", "ls", { isComposing: true });
  edit("insertLineBreak", "ls\n", { isComposing: true });
  fire("compositionend");
  edit("insertText", "x", { data: "x" });
  expect(typed()).toBe("ls\rx");
});

test("text edited elsewhere does not let the keyboard rewrite what the shell has", () => {
  const { fire, edit, typed } = setup();
  edit("insertText", "ab", { data: "ab" });
  fire("blur");
  edit("insertText", "c", { data: "c" });
  expect(typed()).toBe("abc");
});

test("a native cut is cancelled so the mirrored line survives", () => {
  const { textarea, fire, edit, typed } = setup();
  edit("insertText", "ls", { data: "ls" });
  const event = fire("beforeinput", { inputType: "deleteByCut", isComposing: false, data: null });
  expect(event.defaultPrevented).toBe(true);
  expect(textarea.value).toBe("ls");
  expect(typed()).toBe("ls");
  // The line is intact, so the next edit still mirrors normally.
  edit("insertText", "ls -l", { data: " -l" });
  expect(typed()).toBe("ls -l");
});

test("a slipped deleteByCut restores the mirror and never sends backspaces", () => {
  const { textarea, fire, edit, sent, typed } = setup();
  edit("insertText", "ls", { data: "ls" });
  // A cut that bypassed beforeinput deleted the text; only the input event arrives.
  textarea.value = "";
  fire("input", { inputType: "deleteByCut", isComposing: false });
  expect(typed()).toBe("ls");
  // The mirror is restored to the line the shell still has, caret at the end.
  expect(textarea.value).toBe("ls");
  expect(textarea.selectionStart).toBe(2);
  // The next edit deltas from the restored base and sends only the new character.
  edit("insertText", "lsx", { data: "x" });
  expect(typed()).toBe("lsx");
  expect(sent[sent.length - 1]).toBe("x");
});

test("a cut during composition leaves the composed word intact", () => {
  const { fire, edit, typed } = setup();
  fire("compositionstart");
  edit("insertCompositionText", "go", { isComposing: true });
  const event = fire("beforeinput", { inputType: "deleteByCut", isComposing: true, data: null });
  expect(event.defaultPrevented).toBe(true);
  fire("compositionend", { data: "go" });
  expect(typed()).toBe("go");
});

test("controlCode maps letters and shell symbols to their control characters", () => {
  expect(controlCode("c")).toBe("\x03");
  expect(controlCode("R")).toBe("\x12");
  expect(controlCode("[")).toBe("\x1b");
  expect(controlCode(" ")).toBe("\x00");
  expect(controlCode("1")).toBeNull();
  expect(controlCode("ab")).toBeNull();
});

test("sticky ctrl turns the next typed letter into its control code once", () => {
  const { input, fire, edit, typed } = setup();
  let used = 0;
  input.armCtrl(() => used++);
  fire("compositionstart");
  edit("insertCompositionText", "r", { isComposing: true });
  expect(typed()).toBe("\x12");
  edit("insertCompositionText", "rg", { isComposing: true });
  fire("compositionend");
  expect(typed()).toBe("\x12g");
  expect(used).toBe(1);
  // The composed line was never typed as such, so later edits start fresh.
  edit("insertText", "x", { data: "x" });
  expect(typed()).toBe("\x12gx");
});

test("sticky ctrl applies to a hardware key without ghostty typing it too", () => {
  const { input, fire, typed } = setup();
  input.armCtrl(() => {});
  let stopped = false;
  const event = fire("keydown", {
    key: "d",
    keyCode: 68,
    isComposing: false,
    stopPropagation: () => {
      stopped = true;
    },
  });
  expect(typed()).toBe("\x04");
  expect(event.defaultPrevented).toBe(true);
  expect(stopped).toBe(true);
});

test("a key bar press mid-word does not let autocorrect erase across it", () => {
  const { input, fire, edit, typed } = setup();
  fire("compositionstart");
  edit("insertCompositionText", "gi", { isComposing: true });
  input.reset();
  edit("insertCompositionText", "git", { isComposing: true });
  fire("compositionend");
  edit("insertText", "x", { data: "x" });
  expect(typed()).toBe("gitx");
});
