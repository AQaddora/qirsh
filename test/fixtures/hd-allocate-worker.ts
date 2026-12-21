// Child process for the HD allocation race test: opens the shared database file and allocates `count` indexes.
// Usage: node --import tsx test/fixtures/hd-allocate-worker.ts <db path> <project id> <count> <label>
import { openDatabase } from "../../src/db.js";
import { HdAddressBook } from "../../src/hd-addresses.js";

const [path, projectId, count, label] = process.argv.slice(2);
const db = openDatabase(path!);
const book = new HdAddressBook(db);
const out: { index: number; address: string }[] = [];
for (let i = 0; i < Number(count); i++) {
  const a = book.allocate(projectId!, `${label}-${i}`);
  out.push({ index: a.index, address: a.address });
}
db.close();
process.stdout.write(JSON.stringify(out));
