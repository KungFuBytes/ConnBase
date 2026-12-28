import { strToU8, zipSync } from 'fflate';
import type { ImportReview, ImportSelection } from '../../shared/types/workspace';
import { reviewLabels } from '../../shared/utils/importMapping';

const ns = 'http://schemas.openxmlformats.org';
const office = ns + '/officeDocument/2006/relationships';
const sheet = ns + '/spreadsheetml/2006/main';
const rel = ns + '/package/2006/relationships';

// Every cell is an explicit inline string, never a formula, numeric guess or hyperlink.
// Protect literal OOXML escape sequences before encoding control characters.
function inlineText(value: unknown) {
  const text = value === null ? 'NULL' : value === undefined ? '' : value === '' ? '""' : String(value);
  if (text.length > 32767) throw new Error('差异值超过 Excel 单元格长度限制，未生成报告。');
  return text.replace(/_x[0-9a-f]{4}_/gi, s => '_x005F_' + s.slice(1))
    .replace(/[\x00-\x08\x0b-\x0d\x0e-\x1f\ufffe\uffff]/g, c => '_x' + c.charCodeAt(0).toString(16).padStart(4, '0') + '_')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function reviewWorkbook(review: ImportReview, selection: ImportSelection[]) {
  const selected = new Map(selection.map(item => [item.position, new Set(item.fields)]));
  const lines: string[] = [];
  let size = 0;
  function add(values: unknown[]) {
    const position = lines.length + 1;
    const cells = values.map((v, i) => {
      const ref = String.fromCharCode(65 + i) + position;
      return `<c r="${ref}" t="inlineStr" s="${position === 1 ? 1 : 0}"><is><t xml:space="preserve">${inlineText(v)}</t></is></c>`;
    });
    const line = `<row r="${position}">${cells.join('')}</row>`;
    size += Buffer.byteLength(line);
    if (size > 32 * 1024 * 1024) throw new Error('差异报告超过 32 MiB，请分批核对。');
    lines.push(line);
  }
  const title=review.match.kind==='primary'?'主键':'业务键 · '+review.match.index;
  add(['源行号', '状态', title, '差异字段', '数据库旧值', '文件拟写值', '勾选更新', '说明']);
  for (const row of review.rows) {
    const keys = Object.entries(row.matchValues).map(([key, v]) => key + '=' + (JSON.stringify(v) ?? '缺失')).join('、');
    const common = [row.position, reviewLabels[row.status], keys];
    if (!row.cells.length) add([...common, undefined, undefined, undefined, '否', row.reason]);
    for (const cell of row.cells) {
      const marked = row.status === 'changed' && selected.get(row.position)?.has(cell.field);
      add([...common, cell.field, cell.original, cell.proposed, marked ? '是' : '否', row.reason]);
    }
  }
  const widths = [12, 16, 38, 22, 32, 32, 14, 38].map((width, i) =>
    `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`).join('');
  const files = {
    '[Content_Types].xml': `<Types xmlns="${ns}/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
      <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
      <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
    </Types>`,
    '_rels/.rels': `<Relationships xmlns="${rel}"><Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${sheet}" xmlns:r="${office}"><sheets>
      <sheet name="差异报告" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${rel}">
      <Relationship Id="rId1" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="rId2" Type="${office}/styles" Target="styles.xml"/>
    </Relationships>`,
    'xl/styles.xml': `<styleSheet xmlns="${sheet}">
      <fonts count="2"><font><sz val="11"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/></font></fonts>
      <fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>
        <fill><patternFill patternType="solid"><fgColor rgb="FF204568"/><bgColor indexed="64"/></patternFill></fill></fills>
      <borders count="1"><border/></borders>
      <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
      <cellXfs count="2"><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
        <xf numFmtId="49" fontId="1" fillId="2" borderId="0" xfId="0" applyFill="1" applyFont="1"/></cellXfs>
      <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
    </styleSheet>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${sheet}">
      <sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
      <cols>${widths}</cols><sheetData>${lines.join('')}</sheetData>
      <autoFilter ref="A1:H${lines.length}"/></worksheet>`,
  };
  return zipSync(Object.fromEntries(Object.entries(files).map(([name, xml]) => [name, strToU8(xml)])), { level: 3 });
}
