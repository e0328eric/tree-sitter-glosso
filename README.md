# tree-sitter-glosso

Tree-sitter grammar for Glosso.

It follows the compiler's parser (`../glosso/src/parser.rs`) as of 2027-01-01.

## Design

The grammar was rewritten so that its parse table stays well inside
tree-sitter's limit of 65,535 parse actions. The previous grammar reached
65,312 actions in 47,509 states. Any new rule failed to generate, so an applied
associated-function projection such as `Pointer_Family(P).Pointer(T)` could
not be accepted in a parameter or result type (generic-constraints §20.1,
§22.3). The current grammar has about 15,600 states and 19,800 actions.
`src/parser.c` is about 45 MB, and generation takes about half a minute.

Three choices keep the table small:

- **Types have their own rules** (`_type`). They are used only where the
  compiler reads an annotation: after `:` in a declaration, parameter or field,
  after `->`, inside `cast(...)`, and in an instance or inherent head. A type
  position never shares a parser state with an expression.
- **A type written as a value is an expression**, as it is to the compiler:
  `*T` and `?T` are prefix operators, `E![]u8` is the infix `!`, `[]u8` is a
  bracket type whose element is an expression, and `Box(s64)` is a call.
  Highlight queries still mark the type names in these positions.
  The one place where both meet is an argument of a type, which may be any
  constant expression (`Fixed(N + 1)`, `Files(.Read | .Write)`). The scanner
  puts a token without text before such an argument, so the two still share no
  state.
- **A pattern is an expression.** Case labels and the patterns of
  `#pattern` arms, bindings and quotes use the expression rules. The forms only
  patterns use are `name @ p` (an infix operator), `== value`
  (`constant_pattern`) and `...` (`pattern_rest`).

Single-statement `#code` quotes are limited to the forms the compiler's
sources use: a block, an expression (`#code total += 14`), a one-line `if`
(`#code if ready finish()`), a whole switch (`#code if n == { case 1; ...; }`,
`#code #if LEVEL == { ... }`), or a declaration as a constant's value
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
  `#fn_ptr`, top-level `distinct`, constants, globals, `#comptime expr;`,
  `#insert expr;`, and `#assert` and `#compile_error`, which stand among the
  declarations at the top level and in a module `#if` as compile-time checks
  (`#if OUT.os == .Windows { #compile_error "no Windows build"; }`). In a
  body their `;` is optional. Braced `#comptime { ... }` and `#code { ... }`
  values take an optional `;`.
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

  `#import,hide "forum.glo" { Thread };` and `#export,hide` bring every name but
  the listed ones, so they always take a list. An import is an expression too:
  `(#import "geometry.glo").Point` names one declaration where a value, a type
  or a class stands, and `#import "csv.glo"` is a module given as an argument or
  named in a body (`Csv :: #import "csv.glo";`). It takes module arguments and
  no list.

  Visibility regions are `#enable(public)`, `#enable(public,unit)`,
  `#enable(public,to("./parser.glo"))` and `#disable(public)`.
- **Generic constraints**: `where` takes a condition or a `{ ... }` block, on
  procedures, instances, classes, structs and unions, and follows the
  directives (`Monad :: typeclass(M: (type) -> type) #derive(derive_monad)
  where Applicative(M) { ... }`). It decides only whether the declaration
  applies, so it names nothing. Classes take at least one parameter, `#require(params) { ... }`
  members, `#concept`, and associated members of any kind. A class is declared
  at the top level or among the statements of a `#code` quote, not in a body,
  and an instance head names at least one type (`void ::: instance C`, not
  `() ::: instance C`). Parameter types take `#forall(A) (x: A) -> A`.
  Binders include `$T`, `$F($A)`, `$M/Matrix($T, 2, $N)` and value/constructor
  binders in type headers. An argument for a value parameter is a type's name,
  a literal or a call, which read as a type, or any other constant expression:
  `Pack(T, N + 1)`, `Fixed(!true)`, `Row(ifx WIDE A else B)`, and a union's
  variant with its payload, `Drawn(.Line(3))`. `#require` outside a class, `#specialize`,
  `#meaningful` and the qualified forms `T,,foo`, `Slice,,[0]` and `Num,,+` are
  rejected. `,,` names a label (`worker,,'entry` or `worker,,entry`).
- **Struct fields** of one type can be declared together, `x, y: f32 = 1;`.
  After a field, `style.margin.top = 2;` gives a default to a part of it.
- **Casts and pointers**: `cast,pun,const(*u32) p`, `p.cast,align(*#align 16 f32)`,
  `acast e`, `&!x` and `x.&!` for many-pointer addresses, and
  `*const #align 16 volatile T` with at most one `#align`. Struct alignment is
  `struct #align N { ... }` with any constant expression for `N`.
- **Foreign code**: `#callconv(.C)` on signatures and procedure-pointer types,
  `Va_List(.Win64)`, `Simd(f32, 2 * 4)`, and union tag types with variant tags
  (`union u8 { Eof :: 0; Ident: str :: 7; }`). A procedure type written in
  place takes one convention after its result, as a field, parameter, local
  or cast type: `output: (this: *Out, text: cstring16) -> u64 #c_call;`. After
  the result of a procedure, a `#fn_ptr` or a procedure type the directive is
  that one's, so a returned procedure type takes its own in parentheses,
  `-> ((x: s64) -> s64 #c_call)`.
- **Lambdas** take `#capture(=, &total, n = f())` and `#mutable` before the body.
- **Labels**: `'name:` before a block, a `while` or `for` loop, or an `#inline`
  loop names it for `break :'name` and `continue :'name`, and `'name;` is a
  position for `goto`. A `break` takes a value (`break :'search row * 5;`).
  Where a value is expected, a labelled block is an expression and a loop is a
  `while_expression` or `for_expression`, whose `else` gives the value when
  the loop ends without a `break`:

  ```glosso
  index := for value, i: values { if value > 2 break i; } else -1;
  sign := 'b: { if n < 0 break :'b -1; break :'b 1; };
  ```

  Where a statement may begin, a loop or a labelled block is a statement, as in
  the compiler, so `if c while x {} else y;` gives the `else` to the `if`.
- **`ifx`** ends its condition before a value that would otherwise continue
  it: `ifx flag .{ 1, 0 } else .{ 0, 1 }`, `ifx c (#import "M").X else y`, and
  `ifx night .Grass else .Snow`. A spaced `.Name` is the value only where the
  condition would run into the `else`, so `ifx foo .x 1 else 2` tests `foo.x`.
  A literal in the condition stands in parentheses.
- **Switches**, runtime or static, are written `subject == { case ...; }`.
  Runtime switches take pattern cases with comma alternatives and guards. A
  switch's `else;` is the default arm even after a nested `if`, and with
  comments between `else` and `;`.
- **Removed syntax is rejected**: memory contracts and their directives,
  reference types, the `mut` qualifier, `#noreturn`, `#precedence`, `#load`,
  `#public`/`#private` sections, `where N :: e`, a directive after a `where`,
  and a `cast` without a parenthesized type.
  `mut` and `raw` are ordinary names, and `true`/`false` may be declared
  (`true := 1;`) as the compiler allows.

The external scanner in `src/scanner.c` lexes nested block comments. It tells a
symbolic suffix operator from an infix one by the delimiter that follows, and
reads `else;` as a switch's default arm. It also reads the `:` of
`break :'name` and of a label `'name:`, which it takes as one only before a
block, `while`, `for` or `#inline`, as the compiler does. Read by the grammar's
own lexer, that `:` would conflict with `::` and `:=` in every state after a
`break` or a label value, and those states could not be merged: the table
would grow by about 3,000 states. Last, it ends the condition of an `ifx`, an
`if` or a loop before `(#import "M").X`, and that of an `ifx` before
`(#import "M") else`, as the compiler does: elsewhere a `(` after a space still
calls the operand before it. Two more tokens without text stand before the
first value of an `ifx` that starts with `.{`, `.[` or a spaced `.Name`, and
before an argument of a type that is an expression. Native builds must compile the scanner alongside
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
  in an `#inline` loop that generates a switch's arms or a struct literal's
  fields, such as `.{ #inline for f: fields { ``f.x, } }` in a `#code` quote.
- A `break` takes the expression after it as its value, as in the compiler,
  even past the end of a line when its `;` is missing. Before `while`, `for`,
  `return`, `break`, `continue`, `#insert` and `#inline`, the compiler ends
  the `break` instead and reads the next statement. (Before `#try defer`, the
  grammar reports an error.)
- A `;` after a loop or labelled block that begins a statement makes it an
  expression statement here, `while c { ... };`. The compiler rejects the `;`.
- After a lambda's result, `|k: s64| -> (x: s64) -> s64 #c_call { ... }` gives
  the convention to the returned procedure type. The compiler refuses a
  convention there: a lambda has the one of the procedure type it converts
  to, and a returned type takes its own in parentheses.

Two forms need braces here and not in the compiler. A quote of one declaration
stands without them as a constant's value, after `#insert` in a body
(`` #insert #code ``NAME := 41; ``) and after `return`; as an argument it is
written `declare(#code { x := 1; })`. The other is a single `if` quoted by
`#code` whose body starts with an import, `#code if VERBOSE { (#import
"log.glo").start(); }`. Without the braces the import would be read as an argument.

An operator of the program's own is read between two operands and after one. In
front of its operand, as in `f(<>b)`, it is an error here.

A class may stand only among a `#code` quote's own statements. The compiler's
parser also takes one in a block, `if` or `#if` nested inside the quote, but
no such quote can be inserted: a top-level `#insert` takes only declarations,
and code inserted into a body declares no class.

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

The committed parser comes from tree-sitter 0.27. Version 0.26.11 rejects the
letters `ſ` and `K` (U+212A) in strings and comments.

```sh
tree-sitter generate
tree-sitter test
tree-sitter parse ../glosso/std/**/*.glo ../glosso/examples/**/*.glo
```
