export type FieldIssues = Readonly<Record<string, string>>;

export class FieldErrors extends Error {
  readonly fields: FieldIssues;

  constructor(fields: FieldIssues, options?: ErrorOptions) {
    super(Object.values(fields)[0], options);
    this.name = "FieldErrors";
    this.fields = fields;
  }
}

export function checkFields(fields: Readonly<Record<string, string | undefined>>) {
  const failed = Object.entries(fields).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  );
  if (failed.length) throw new FieldErrors(Object.fromEntries(failed));
}
