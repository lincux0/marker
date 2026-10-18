// Table pointer and formatting regression; run with the existing Playwright MCP against Vite preview on 127.0.0.1:5173.
async (page) => {
  const context = await page.context().browser().newContext({ viewport: { width: 720, height: 760 } });
  await context.addInitScript(() => {
    const handlers = [];
    window.markerTest = { sent: [], receive: data => handlers.forEach(handler => handler({ data })) };
    window.chrome = { webview: { postMessage: data => window.markerTest.sent.push(data), addEventListener: (_, handler) => handlers.push(handler) } };
  });
  const editor = await context.newPage();
  const sessionId = 'abcdefabcdefabcdefabcdefabcdefab';
  const source = '| 左列 | 中列 | 右列 |\n| --- | --- | --- |\n| 左列开头：这是一段很长的单元格文字，用于检查第二视觉行和第三视觉行是否可以鼠标定位和拖动选择。 | **中列开头：这是一段很长的粗体文字**，后面还有更多折行内容以及 `inline code`。 | 右列开头：这是一段很长的单元格文字，用于检查第二视觉行和第三视觉行是否可以鼠标定位和拖动选择。 |\n';
  const check = (value, message) => { if (!value) throw new Error(message); };
  let requestNumber = 0;
  const receive = message => editor.evaluate(packet => window.markerTest.receive(packet), { protocolVersion: 1, sessionId, ...message });
  const snapshot = async () => {
    const requestId = `table-edit-${++requestNumber}`;
    await receive({ type: 'requestSnapshot', requestId });
    const message = await editor.evaluate(id => window.markerTest.sent.findLast(item => item.type === 'snapshot' && item.requestId === id), requestId);
    check(message, 'Snapshot request did not return a fresh snapshot');
    return message.text;
  };
  const reset = async text => {
    await editor.keyboard.press('Control+a');
    await editor.keyboard.insertText(text);
  };
  const visibleChars = async (cell, marker) => cell.evaluate((element, marker) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode()) && !node.textContent.includes(marker)) { }
    if (!node) throw new Error(`Text node not found: ${marker}`);
    const result = [];
    for (let offset = node.textContent.indexOf(marker); offset < node.textContent.length; offset++) {
      const range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + 1);
      const rect = range.getBoundingClientRect();
      if (rect.width && rect.height) result.push({
        char: node.textContent[offset], offset, nodeText: node.textContent,
        x: rect.left + rect.width * .15, y: rect.top + rect.height / 2, top: Math.round(rect.top), left: rect.left, width: rect.width,
      });
    }
    return result;
  }, marker);
  const visualRows = chars => [...new Set(chars.map(char => char.top))].sort((a, b) => a - b);
  const rowChars = (chars, top) => chars.filter(char => char.top === top && char.char.trim());
  const drag = async (chars, reverse = false) => {
    const start = chars[0], end = chars.at(-1);
    const point = (char, right) => ({ x: char.left + char.width * (right ? .85 : .15), y: char.y });
    const from = reverse ? point(end, true) : point(start, false);
    const to = reverse ? point(start, false) : point(end, true);
    await editor.mouse.move(from.x, from.y);
    await editor.mouse.down();
    await editor.mouse.move(to.x, to.y, { steps: 8 });
    await editor.mouse.up();
  };
  try {
    await editor.goto('http://127.0.0.1:5173/index.html');
    await receive({ type: 'initialize', text: source });
    await editor.locator('.cm-md-table-last').waitFor();
    const cells = editor.locator('.cm-md-table-cell');
    check(await cells.count() === 6, 'Three-column table header/body layout changed');

    // Clicking the second visual line must place the caret at that cell's source offset.
    const clickChecks = [
      [3, '左列开头'], [4, '中列开头'], [5, '右列开头'],
    ];
    for (const [cellIndex, marker] of clickChecks) {
      const chars = await visibleChars(cells.nth(cellIndex), marker);
      const rows = visualRows(chars);
      check(rows.length >= 2, `${marker} cell did not wrap to at least two visual lines`);
      const target = rowChars(chars, rows[1])[0];
      check(target, `No visible second-line character in ${marker} cell`);
      await editor.mouse.click(target.x, target.y);
      await editor.keyboard.insertText('§');
      const actual = await snapshot();
      const expectedIndex = source.indexOf(target.nodeText) + target.offset;
      check(actual.indexOf('§') === expectedIndex, `${marker} second-line click landed at ${actual.indexOf('§')}, expected ${expectedIndex}`);
      await editor.keyboard.press('Control+z');
      check(await snapshot() === source, `${marker} click insertion undo changed the source`);
    }

    // Drag across the third visual line, bold, toggle it off, then verify both undo steps.
    const leftChars = await visibleChars(cells.nth(3), '左列开头');
    const leftRows = visualRows(leftChars);
    const boldSelection = rowChars(leftChars, leftRows[2]).slice(1, 7);
    check(boldSelection.length === 6, 'Could not locate six characters on the third visual line');
    await drag(boldSelection);
    await editor.keyboard.press('Control+b');
    const boldSource = source.indexOf(boldSelection[0].nodeText) + boldSelection[0].offset;
    const boldValue = boldSelection.map(char => char.char).join('');
    const boldText = await snapshot();
    const expectedBold = source.slice(0, boldSource) + `**${boldValue}**` + source.slice(boldSource + boldValue.length);
    check(boldText === expectedBold, `Ctrl+B did not wrap the dragged table text: ${JSON.stringify(boldText)}`);
    await editor.keyboard.press('Control+b');
    check(await snapshot() === source, 'Ctrl+B toggle did not remove table bold markers');
    await editor.keyboard.press('Control+z');
    check(await snapshot() === expectedBold, 'Undo did not restore table bold formatting');
    await editor.keyboard.press('Control+z');
    check(await snapshot() === source, 'Second undo did not restore the original table source');

    // Reverse drag within the formatted middle cell and verify Ctrl+I preserves its exact range.
    await reset(source);
    const middleChars = await visibleChars(cells.nth(4), '中列开头');
    const middleRows = visualRows(middleChars);
    const italicSelection = rowChars(middleChars, middleRows[1]).slice(1, 6);
    check(italicSelection.length === 5, 'Could not locate five characters in the middle cell');
    await drag(italicSelection, true);
    await editor.keyboard.press('Control+i');
    const italicSource = source.indexOf(italicSelection[0].nodeText) + italicSelection[0].offset;
    const italicValue = italicSelection.map(char => char.char).join('');
    const expectedItalic = source.slice(0, italicSource) + `*${italicValue}*` + source.slice(italicSource + italicValue.length);
    check(await snapshot() === expectedItalic, 'Reverse drag and Ctrl+I changed the wrong middle-cell text');

    // Source mode round-trip and ordinary heading/paragraph rendering remain intact.
    await reset('# 普通标题\n\n普通段落内容。\n\n' + source);
    const beforeMode = await snapshot();
    await editor.keyboard.press('Control+Alt+m');
    const sourceModeOn = await editor.evaluate(() => window.markerTest.sent.filter(item => item.type === 'sourceMode').at(-1)?.sourceMode);
    check(sourceModeOn === true, 'Keyboard source-mode shortcut did not enable source mode');
    await receive({ type: 'editorCommand', command: 'toggleSource' });
    const sourceModeOff = await editor.evaluate(() => window.markerTest.sent.filter(item => item.type === 'sourceMode').at(-1)?.sourceMode);
    check(sourceModeOff === false && await snapshot() === beforeMode, 'Source-mode round-trip changed the document text');
    check(await editor.locator('.cm-md-heading').count() === 1, 'Ordinary heading rendering disappeared');
    check((await editor.locator('.cm-line').allTextContents()).some(text => text.includes('普通段落内容。')), 'Ordinary paragraph rendering disappeared');
    check(await editor.locator('.cm-md-table-header .cm-md-table-cell').count() === 3, 'Table header layout disappeared after editing');
    return { passed: true, clickCells: ['left', 'middle', 'right'], checks: ['second-visual-line-hit-and-undo', 'third-line-drag-bold-toggle-and-undo', 'reverse-drag-middle-cell-italic', 'source-mode-round-trip', 'heading-paragraph-and-header-preserved'] };
  } finally { await context.close(); }
}
