# tree-sitter-glosso

Tree-sitter grammar for Glosso.

It follows the compiler's parser (`../glosso/src/parser.rs`) as of 2026-12-08.

## Design

The grammar was rewritten so that its parse table stays well inside
tree-sitter's limit of 65,535 parse actions. The previous grammar reached
65,312 actions in 47,509 states. Any new rule failed to generate, so an applied
associated-function projection such as `Pointer_Family(P).Pointer(T)` could
not be accepted in a parameter or result type (generic-constraints §20.1,
§22.3). The current grammar has about 11,200 states and 15,900 actions.
`src/parser.c` is about 31 MB, and generation takes a few seconds.

Three choices keep the table small:

- **Types have their own rules** (`_type`). They are used only where the
  compiler reads an annotation: after `:` in a declaration, parameter or field,
  after `->`, inside `cast(...)`, and in an instance or inherent head. A type
  position never shares a parser state with an expression.
- **A type written as a value is an expression**, as it is to the compiler:
  `*T` and `?T` are prefix operators, `E![]u8` is the infix `!`, `[]u8` is a
  bracket type whose element is an expression, and `Box(s64)` is a call.
  Highlight queries still mark the type names in these positions.
- **A pattern is an expression.** Case labels and the patterns of
  `#pattern` arms, bindings and quotes use the expression rules. The forms only
  patterns use are `name @ p` (an infix operator), `== value`
  (`constant_pattern`) and `...` (`pattern_rest`).

Single-statement `#code` quotes are limited to the forms the compiler's
sources use: a block, an expression (`#code total += 14`), a one-line `if`
(`#code if ready finish()`), or a declaration as a constant's value
(`STEP :: #code slot := 1 #align 32;`). Permitting any statement in every
expression position used to account for more than half of the table.

## Language notes

- **Operator precedence** follows the Prelude: `..` < `||` < `&&` <
  `==` `!=` < `<` `<=` `>` `>=` `<=>` < `|` < `^` < `&` < `<<` `<<|` `>>` <
  `+` `-` and their `%`/`|` forms < `*` `/` `%` and theirs. A program declares
  the level of its own operators (`#operator(left, 19)`), which a grammar
  cannot see, so they all share one level above `*`. Compound assignment is
  an expression of the lowest level and associates to the right
  (`x += y += z`).
- **Declarations end with `;`** unless they end with their own body:
  imports and exports (with or without a selection list), `#library`,
  `#fn_ptr`, top-level `distinct`, constants, globals, `#comptime expr;` and
  `#insert expr;`. Braced `#comptime { ... }` and `#code { ... }` values take an
  optional `;`.
- **Modules** declare parameters with
  `#module_params(T: type, COUNT: ssize = 4, ENABLED := false);`. Imports and
  exports name the module, then optional arguments, then optional selected
  names:

  ```glosso
  #import "Glosso"(DYLIB_PREFIX = "$ORIGIN/../share");
  #export "./core.glo"(DYLIB_PREFIX) { parse, Tokens };
  Math :: #import "Math/Core" { sqrt, Fractional, Ops.'+' };
  #import "M" {};
  ```

  Visibility regions are `#enable(public)`, `#enable(public,unit)`,
  `#enable(public,to("./parser.glo"))` and `#disable(public)`.
- **Generic constraints**: `where` takes a condition, a `{ ... }` block or
  `N :: e`. Classes take `#require(params) { ... }` members, `#concept`, and
  associated members of any kind. Parameter types take `#forall(A) (x: A) -> A`.
  Binders include `$T`, `$F($A)`, `$M/Matrix($T, 2, $N)` and value/constructor
  binders in type headers. `#require` outside a class, `#specialize`,
  `#meaningful` and the qualified forms `T,,foo`, `Slice,,[0]` and `Num,,+` are
  rejected. `,,` names a label (`worker,,'entry` or `worker,,entry`).
- **Casts and pointers**: `cast,pun,const(*u32) p`, `p.cast,align(*#align 16 f32)`,
  `acast e`, `&!x` and `x.&!` for many-pointer addresses, and
  `*const #align 16 volatile T` with at most one `#align`. Struct alignment is
  `struct #align N { ... }` with any constant expression for `N`.
- **Foreign code**: `#callconv(.C)` on signatures and procedure-pointer types,
  `Va_List(.Win64)`, `Simd(f32, 2 * 4)`, and union tag types with variant tags
  (`union u8 { Eof :: 0; Ident: str :: 7; }`).
- **Lambdas** take `#capture(=, &total, n = f())` and `#mutable` before the body.
- **Switches**, runtime or static, are written `subject == { case ...; }`.
  Runtime switches take pattern cases with comma alternatives and guards. A
  switch's `else;` is the default arm even after a nested `if`, and with
  comments between `else` and `;`.
- **Removed syntax is rejected**: memory contracts and their directives,
  reference types, the `mut` qualifier, `#noreturn`, `#precedence`, `#load`,
  `#public`/`#private` sections, and a `cast` without a parenthesized type.
  `mut` and `raw` are ordinary names, and `true`/`false` may be declared
  (`true := 1;`) as the compiler allows.

The external scanner in `src/scanner.c` lexes nested block comments. It tells a
symbolic suffix operator from an infix one by the delimiter that follows, and
reads `else;` as a switch's default arm. Native builds must compile it alongside
`src/parser.c`.

## Known differences from the compiler

The grammar reads a few rare forms with a different tree from the compiler's.
All of them still parse without errors:

- In a pattern, `|` binds tighter than a range, as it does between values, so
  `case 1..=9 | 20..;` nests the ranges. The compiler reads alternatives of
  ranges. A leading `?` takes one operand: `?1..=5` is `(?1)..=5`.
- A constant pattern's value takes the operators tighter than `|`
  (`== n * 3 | == m`). The compiler also includes `&&`, `||` and comparisons
  there.
- `[2]s32.[...]` gives the literal to the element, `s32.[...]`, rather than to
  the bracket type `[2]s32`.
- An expression statement may end with `,`. The compiler allows this only
  inside an `#inline` loop in an expression, such as `.{ #inline for f: fields { ``f.x, } }`.

Checks that the compiler makes after parsing are not part of the grammar. For
example, it rejects `name @ ...` and a struct alignment written as a single
parenthesized expression.

## Building

Enter the Nix development shell and build the WebAssembly parser:

```sh
nix develop
tree-sitter build --wasm
```

This produces `tree-sitter-glosso.wasm` in the project directory.

```sh
tree-sitter generate
tree-sitter test
tree-sitter parse ../glosso/std/**/*.glo ../glosso/examples/**/*.glo
```
