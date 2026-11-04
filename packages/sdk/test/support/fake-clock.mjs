// Test-only preload. When RETRYSAFE_TEST_CLOCK_FILE names a file holding a number of
// milliseconds, every Date in this process runs that far ahead of real time. A test moves
// time forward by rewriting the file, so a real server binary can be made to see a key expire.
import { readFileSync } from "node:fs";

const file = process.env.RETRYSAFE_TEST_CLOCK_FILE;
if (file !== undefined && file !== "") {
  const RealDate = Date;
  const offset = () => {
    try {
      return Number(readFileSync(file, "utf8")) || 0;
    } catch {
      return 0;
    }
  };
  class ShiftedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(RealDate.now() + offset());
      else super(...args);
    }
    static now() {
      return RealDate.now() + offset();
    }
  }
  globalThis.Date = ShiftedDate;
}
