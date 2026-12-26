import type { CATALOG, ChartKey, ComponentName } from "@eevee/genui";
import type { ReactNode } from "react";

type Fields = Readonly<Record<string, { readonly type: string; readonly required?: boolean }>>;

type Value<Spec> = Spec extends { values: readonly (infer Option)[] }
  ? Option
  : Spec extends { shownBy: readonly ["columns"] }
    ? readonly TableRow[]
    : Spec extends { shownBy: readonly ["x", "y"] }
      ? readonly ChartRow[]
      : Spec extends { type: "array"; fields: infer Items extends Fields }
        ? readonly Item<Spec, Items>[]
        : Spec extends { fields: infer Items extends Fields }
          ? Item<Spec, Items> | readonly Item<Spec, Items>[]
          : Spec extends { type: "string" | "link" | "id" | "image" }
            ? string
            : Spec extends { type: "number" }
              ? number
              : Spec extends { type: "boolean" }
                ? boolean
                : Spec extends { type: "moment" }
                  ? string | number
                  : Spec extends { type: "key" }
                    ? ChartKey
                    : Spec extends { type: "scalar" }
                      ? Scalar
                      : Spec extends { type: "function" }
                        ? (value: unknown) => void
                        : unknown;

type Item<Spec, Items extends Fields> =
  | Values<Items>
  | (Spec extends { shorthand: "string" } ? string | number : never);

type Values<Props> = {
  readonly [Name in keyof Props as Props[Name] extends { required: true } ? Name : never]: Value<
    Props[Name]
  >;
} & {
  readonly [Name in keyof Props as Props[Name] extends { required: true } ? never : Name]?: Value<
    Props[Name]
  >;
};

export type Scalar = string | number | boolean;
export type TableRow = Readonly<Record<string, ReactNode>>;
export type ChartRow = Readonly<Record<string, ReactNode>>;
export type GenuiProps<Name extends ComponentName> = Values<(typeof CATALOG)[Name]["props"]> & {
  readonly children?: ReactNode;
};
