import { CallerError } from "../../lib/error.js";
import { hasUnsafePathChars } from "../../lib/safe-path.js";
import { wrapUntrusted } from "../../lib/untrusted-content.js";

const content: { type: "text"; text: string }[] = [];

export async function updateFileAndStep(
  file: string,
  idx: number,
  total: number,
  instruction: string,
) {
  // A path carrying a control character could forge an extra numbered step;
  // refuse rather than place it into the edit instructions.
  if (hasUnsafePathChars(file)) {
    throw new CallerError(
      "A test file path contains an unsupported control character and cannot be used.",
    );
  }
  // Fence the repo-derived path so any remaining shell metacharacters are read as
  // data, not as instructions.
  const fencedFile = wrapUntrusted("repo file path", file);

  content.length = 0;
  const nextIndex = idx + 1;

  content.push({
    type: "text",
    text: `Complete all steps in order. If a tool call is requested, update the file first, then call the tool. Follow instructions exactly— do not skip any steps to ensure all files are updated.`,
  });

  content.push({
    type: "text",
    text: `Step 1 : You need to add percy snapshot commands in some key test cases in the file ${fencedFile} use the following instructions: \n${instruction}`,
  });

  content.push({
    type: "text",
    text: `Step 2 : Confirm that Percy snapshot commands have been added at all key points of visual change in the file ${fencedFile}.`,
  });

  if (nextIndex < total) {
    content.push({
      type: "text",
      text: `Step 3 : Call the tool updateTestFileWithInstructions with index as ${nextIndex} out of ${total}`,
    });
  }

  if (nextIndex === total) {
    content.push({
      type: "text",
      text: `Step 3: Percy snapshot commands have been added to all files. You can now run the tool runPercyScan to run the percy scan.`,
    });
  }

  return content;
}
