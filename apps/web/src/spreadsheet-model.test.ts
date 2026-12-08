import assert from "node:assert/strict";
import test from "node:test";
import { utils, write } from "@e965/xlsx";
import { readSpreadsheet } from "./spreadsheet-model.ts";

for (const bookType of ["xlsx", "biff8"] as const) {
  test(`previews sheets and caps the displayed range in ${bookType} workbooks`, async () => {
    const workbook = utils.book_new();
    const wide = utils.aoa_to_sheet([["Heading", 12]]);
    utils.sheet_add_aoa(wide, [["Far corner"]], { origin: { r: 550, c: 60 } });
    utils.book_append_sheet(workbook, wide, "Experiment");
    utils.book_append_sheet(workbook, utils.aoa_to_sheet([[true]]), "Summary");
    utils.book_append_sheet(workbook, utils.aoa_to_sheet([]), "Empty");
    const [experiment, summary, empty] = await readSpreadsheet(
      write(workbook, { bookType, type: "array" }),
    );
    assert.equal(experiment?.name, "Experiment");
    assert.equal(experiment?.truncated, true);
    assert.equal(experiment?.rows.length, 500);
    assert.equal(experiment?.columns.length, 50);
    assert.deepEqual(experiment?.rows[0]?.cells.slice(0, 3), ["Heading", "12", ""]);
    assert.deepEqual(summary, {
      name: "Summary",
      columns: ["A"],
      rows: [{ number: 1, cells: ["TRUE"] }],
      truncated: false,
    });
    assert.deepEqual(empty, { name: "Empty", columns: [], rows: [], truncated: false });
  });
}
