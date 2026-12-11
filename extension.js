const vscode = require('vscode');

const WORD_CHAR = /[\p{L}\p{N}]/u;
const MARKUP_CHAR = /[*_~`[\]!]/;
const FENCE_LINE = /^[ \t>]*(`{3,}|~{3,}).*$/gm;
// Markdown that is not shown as text once rendered: link targets, ordered-list numbers, code fences.
const HIDDEN_PATTERNS = [/\]\([^)\s]*(?:\s+"[^"]*")?\)/g, /^[ \t]*(?:>[ \t]*)*\d+[.)](?=[ \t])/gm, FENCE_LINE];
const LINE_PREFIX =
  /^[ \t]*(?:\|[ \t]*)?(?:>[ \t]*)*(?:#{1,6}[ \t]+|[-*+][ \t]+|\d+[.)][ \t]+)?(?:\[[ xX]\][ \t]+)?[*_~`[!]*$/;
const TABLE_ROW = /^[ \t]*\|/;

function hiddenMask(text) {
  const hidden = new Uint8Array(text.length);
  for (const pattern of HIDDEN_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      hidden.fill(1, match.index, match.index + match[0].length);
    }
  }
  return hidden;
}

function visibleWordChars(text) {
  const hidden = hiddenMask(text);
  const positions = [];
  let chars = '';
  for (let i = 0; i < text.length; i++) {
    if (!hidden[i] && WORD_CHAR.test(text[i])) {
      chars += text[i];
      positions.push(i);
    }
  }
  return { chars, positions, hidden };
}

function lineStartOf(text, index) {
  return index === 0 ? 0 : text.lastIndexOf('\n', index - 1) + 1;
}

function count(text, marker) {
  return text.split(marker).length - 1;
}

function expandStart(markdown, hidden, start, lead) {
  let k = lead.length - 1;
  while (start > 0 && markdown[start - 1] !== '\n') {
    const ch = markdown[start - 1];
    if (k >= 0 && ch === lead[k]) {
      k--;
    } else if (!hidden[start - 1] && !MARKUP_CHAR.test(ch)) {
      break;
    }
    start--;
  }
  const lineStart = lineStartOf(markdown, start);
  return LINE_PREFIX.test(markdown.slice(lineStart, start)) ? lineStart : start;
}

function expandEnd(markdown, hidden, end, tail) {
  let k = 0;
  while (end < markdown.length && markdown[end] !== '\n') {
    const ch = markdown[end];
    if (k < tail.length && ch === tail[k]) {
      k++;
    } else if (!hidden[end] && !MARKUP_CHAR.test(ch)) {
      break;
    }
    end++;
  }
  return end;
}

function balanceMarkers(markdown, start, end) {
  let text = markdown.slice(start, end);
  let openFence;
  for (const match of markdown.slice(0, start).matchAll(FENCE_LINE)) {
    openFence = openFence ? undefined : match[0];
  }
  if (openFence) {
    text = `${openFence}\n${text}`;
  }
  const fences = [...text.matchAll(FENCE_LINE)];
  if (fences.length % 2 === 1) {
    text += `\n${fences[fences.length - 1][1]}`;
  }
  if (fences.length > 0) {
    return text;
  }

  const before = markdown.slice(lineStartOf(markdown, start), start);
  for (const marker of ['`', '**']) {
    if (count(before, marker) % 2 === 1) {
      text = marker + text;
    }
    if (count(text, marker) % 2 === 1) {
      text += marker;
    }
  }
  return text;
}

function findMarkdown(markdown, selection, preferLast) {
  const source = visibleWordChars(markdown);
  const wanted = visibleWordChars(selection).chars;
  if (wanted.length === 0) {
    return undefined;
  }
  const at = preferLast ? source.chars.lastIndexOf(wanted) : source.chars.indexOf(wanted);
  if (at < 0) {
    return undefined;
  }

  // Punctuation the user selected before the first / after the last letter, e.g. "(" or ":".
  const lead = selection.match(/^[^\p{L}\p{N}]*/u)[0].replace(/\s/g, '');
  const tail = selection.match(/[^\p{L}\p{N}]*$/u)[0].replace(/\s/g, '');
  let start = expandStart(markdown, source.hidden, source.positions[at], lead);
  let end = expandEnd(markdown, source.hidden, source.positions[at + wanted.length - 1] + 1, tail);

  // Part of a table row does not render as a table, so take whole rows.
  if (TABLE_ROW.test(markdown.slice(lineStartOf(markdown, start)))) {
    start = lineStartOf(markdown, start);
  }
  if (TABLE_ROW.test(markdown.slice(lineStartOf(markdown, end - 1)))) {
    const lineEnd = markdown.indexOf('\n', end);
    end = lineEnd < 0 ? markdown.length : lineEnd;
  }
  return balanceMarkers(markdown, start, end);
}

// A fence longer than any backtick run in the code, so the code cannot close it early.
function fenceCode(code) {
  const longestRun = Math.max(0, ...(code.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  return `${fence}\n${code}\n${fence}`;
}

function toBlockquote(text) {
  return text
    .replace(/^\s*\n/, '')
    .replace(/\s+$/, '')
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
}

async function copyWith(command) {
  await vscode.env.clipboard.writeText('');
  try {
    await vscode.commands.executeCommand(command);
  } catch {
    // Internal command missing in this VS Code version; caller falls back.
  }
  return (await vscode.env.clipboard.readText()).replace(/\r\n/g, '\n');
}

async function insertAtEndOfChatInput(text) {
  await vscode.commands.executeCommand('workbench.action.chat.focusInput');
  await vscode.commands.executeCommand('cursorBottom');
  // Blank line before the quote only if the last line already has text.
  const separator = '${TM_CURRENT_LINE/^(.*\\S)?.*$/${1:+\n\n}/}';
  const snippet = `${separator}${text.replace(/[$}\\]/g, '\\$&')}\n\n$0`;
  await vscode.commands.executeCommand('editor.action.insertSnippet', { snippet });
}

async function quoteCodeBlockSelection() {
  // A chat code block is an embedded editor, so copyItem cannot see its selection. The editor copy
  // command copies the highlighted code, or the whole block if nothing is highlighted.
  const code = (await copyWith('editor.action.clipboardCopyAction')).replace(/\n+$/, '');
  if (code.trim() === '') {
    return false;
  }
  await insertAtEndOfChatInput(toBlockquote(fenceCode(code)));
  return true;
}

async function quoteSelection(args) {
  const previous = await vscode.env.clipboard.readText();
  try {
    if (args?.codeBlock && (await quoteCodeBlockSelection())) {
      return;
    }
    // Internal command: copies the highlighted text in the chat answer, or the whole answer if none.
    let selection = await copyWith('workbench.action.chat.copyItem');
    if (selection.trim() === '') {
      selection = previous.replace(/\r\n/g, '\n');
    }
    if (selection.trim() === '') {
      vscode.window.showWarningMessage('Chat Quote: highlight some text in a chat answer first.');
      return;
    }

    let markdown =
      findMarkdown(await copyWith('workbench.action.chat.copyFinalResponse'), selection, false) ??
      findMarkdown(await copyWith('workbench.action.chat.copyAll'), selection, true);
    if (markdown === undefined) {
      markdown = selection;
      vscode.window.showWarningMessage('Chat Quote: original Markdown not found, so the plain text was quoted.');
    }
    await insertAtEndOfChatInput(toBlockquote(markdown));
  } finally {
    await vscode.env.clipboard.writeText(previous);
  }
}

function activate(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand('chatQuote.quoteSelection', async (args) => {
      try {
        await quoteSelection(args);
      } catch (err) {
        vscode.window.showErrorMessage(`Chat Quote: ${err.message}`);
      }
    })
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
