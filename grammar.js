/**
 * @file Tree-sitter grammar for Glosso
 * @license MIT
 *
 * The grammar follows the compiler's parser (`../glosso/src/parser.rs`), and
 * its shape is chosen to keep the parse table small:
 *
 * - Types have rules of their own (`_type`), used only where the compiler
 *   parses an annotation: after `:` in a declaration, parameter or field,
 *   after `->`, inside `cast(...)`, in an instance head, and so on. A type
 *   position never shares a parser state with an expression, so the two
 *   grammars do not multiply each other's states.
 * - A type written where a value goes is an expression, as in the compiler:
 *   `*T` and `?T` are prefix operators, `E!T` is the infix `!`, `[]T` is a
 *   bracket type and `Box(s64)` is a call.
 * - A pattern is an expression. The compiler tells patterns from constant
 *   expressions by scanning their tokens, so both keep one shape here;
 *   `name @ p`, `== value` and `...` are the forms only patterns use.
 */

/// <reference types="tree-sitter-cli/dsl" />
// @ts-check

// Operator precedence follows the declarations in the compiler's Prelude:
// `..` (2) < `||` (4) < `&&` (6) < `==` `!=` (8) < `<` `<=` `>` `>=` `<=>`
// (10) < `|` (12) < `^` (13) < `&` (14) < `<<` `<<|` `>>` (16) < `+` `-` and
// their `%`/`|` forms (17) < `*` `/` `%` and theirs (18). A program declares
// the precedence of its own operators, which a grammar cannot see; they share
// one level above the standard ones.
const PREC = {
  assignment: 1,
  range: 3,
  or: 4,
  and: 5,
  // A `#pattern` arm's value takes every operator above `&&` (compiler:
  // `parse_pattern_arm`), so `#pattern p = a + b && c` tests `a + b`.
  pattern_arm: 6,
  equality: 7,
  ordering: 8,
  bit_or: 9,
  bit_xor: 10,
  bit_and: 11,
  shift: 12,
  additive: 13,
  multiplicative: 14,
  operator: 15,
  typed_literal: 16,
  unary: 17,
  postfix: 18,
  statement: 19,
};

module.exports = grammar({
  name: "glosso",

  word: ($) => $.identifier,

  // The scanner owns comments, because block comments nest; it tells a
  // symbolic suffix operator from an infix one by looking past trivia to the
  // next delimiter; and it reads `else;`, a switch's default arm, so that a
  // pending `if` before it ends without a parse-time conflict. It also reads
  // the `:` of `break :'name` and of `'name: { ... }`: a `:` of the grammar's
  // own lexer there would conflict with `::` and `:=` in every state after a
  // `break` or a label, and those states could no longer be merged. The last
  // one has no text: it ends the condition of an `ifx`, an `if` or a loop
  // before the `(` of `(#import "M").X`, and that of an `ifx` before
  // `(#import "M") else`, which would call the condition's last operand.
  // `_ifx_value_ahead` does the same for the other values that the condition
  // of an `ifx` would take: `.{`, `.[`, and `.Grass` in `ifx night .Grass
  // else .Snow`. `_expression_argument_ahead` stands before an argument of a
  // type that is an expression (`Fixed(N + 1)`), so that the types' states
  // and the expressions' stay apart.
  externals: ($) => [
    $._symbolic_suffix_operator,
    $.comment,
    $._switch_else,
    $._jump_colon,
    $._label_colon,
    $._import_ahead,
    $._ifx_value_ahead,
    $._expression_argument_ahead,
  ],

  extras: ($) => [/\s/, $.comment],

  supertypes: ($) => [
    $._declaration,
    $._statement,
    $._expression,
    $._type,
  ],

  inline: ($) => [
    $._binding_name,
    $._parameter,
    $._parameter_default,
    $._function_modifier,
    $._bodyless_modifier,
    $._primary_expression,
    $._prefix_operator,
    $._pointer_prefix,
    $._binary_operator,
    $._ordering_operator,
    $._non_paren_type,
    $._type_argument,
    $.type_identifier,
  ],

  conflicts: ($) => [
    // `(T)` is a parenthesized type, `(T) -> U` a procedure type, and
    // `(a: T)` or `(T, U)` a tuple type; the token after `)` decides.
    [$.parenthesized_type, $.type_element],
    [$.tuple_type, $.type_element],
    [$.tuple_type, $._function_signature],
    [$.empty_parameter],
    // A spliced call that ends a quoted body without its `;` reads like the
    // start of an expression statement until the `}`.
    [$._postfix_operand, $._splice_chain],
  ],

  rules: {
    source_file: ($) => repeat($._declaration),

    // ------------------------------------------------------------------
    // Top-level declarations

    _declaration: ($) =>
      choice(
        $.feature_directive,
        $.module_parameters_directive,
        $.top_run_declaration,
        alias($._assert_declaration, $.assert_statement),
        alias($._compile_error_declaration, $.compile_error_statement),
        $.insert_declaration,
        $.import_declaration,
        $.export_declaration,
        $.thread_local_declaration,
        $.conditional_declaration,
        $.instance_declaration,
        $.inherent_declaration,
        $.named_declaration,
      ),

    // `#enable(public)`, `#enable(public,unit)` and
    // `#enable(public,to("module", ...))` start a region of public
    // declarations; `#disable(public)` returns to private ones.
    feature_directive: ($) =>
      seq(
        choice("#enable", "#disable"),
        "(",
        field("feature", $.identifier),
        optional(seq(",", field("audience", $.region_audience))),
        ")",
        optional(";"),
      ),

    region_audience: ($) =>
      choice(
        "unit",
        seq("to", "(", commaSep1(field("recipient", $.string_literal)), ")"),
      ),

    declaration_block: ($) => seq("{", repeat($._declaration), "}"),

    conditional_declaration: ($) =>
      seq(
        "#if",
        field("condition", $._expression),
        field("consequence", $.declaration_block),
        optional(seq(
          "else",
          field("alternative", choice($.declaration_block, $.conditional_declaration)),
        )),
      ),

    // A top-level declaration ends with `;` unless it ends with a braced body
    // of its own, as the compiler requires.
    top_run_declaration: ($) =>
      seq(
        "#comptime",
        choice(
          seq(
            choice(
              field("body", $.block),
              seq($.arrow, field("type", $._type), field("body", $.block)),
            ),
            optional(";"),
          ),
          seq(field("value", $._expression), ";"),
        ),
      ),

    // `#assert` and `#compile_error` stand among the declarations, at the top
    // level and in a module `#if`, and run while compiling as a `#comptime`
    // block holding them would, in the branch that is chosen (compiler:
    // `parse_decl`, bugs 208). Like every declaration that does not end with
    // a body of its own they end with `;` (`require_top_level_terminator`),
    // although the same statements in a body may leave it out.
    _assert_declaration: ($) =>
      seq(
        "#assert",
        optional(field("modifier", $.comptime_modifier)),
        field("condition", $._expression),
        optional(seq(",", field("message", $._expression))),
        ";",
      ),

    _compile_error_declaration: ($) =>
      seq("#compile_error", field("message", $._expression), ";"),

    insert_declaration: ($) =>
      seq(
        "#insert",
        optional($.insert_scope),
        choice(
          prec(1, seq(field("value", $._braced_insert_operand), optional(";"))),
          seq(field("value", $._expression), ";"),
        ),
      ),

    _braced_insert_operand: ($) =>
      choice(
        alias($._insert_run_expression, $.run_expression),
        alias($._block_code_expression, $.code_expression),
      ),

    module_parameters_directive: ($) =>
      seq("#module_params", "(", commaSep($.module_parameter), ")", ";"),

    module_parameter: ($) =>
      seq(
        field("name", $.identifier),
        choice(
          seq(":=", field("default", $._expression)),
          seq(
            ":",
            field("type", $._type),
            optional(seq("=", field("default", $._expression))),
          ),
        ),
      ),

    import_declaration: ($) => $._import_directive,

    export_declaration: ($) => $._export_directive,

    // `#import,hide "M" { X };` brings every name but the listed ones, and so
    // takes a list.
    _import_directive: ($) =>
      seq(
        "#import",
        optional(seq(",", field("modifier", $.import_modifier))),
        field("module", $.string_literal),
        optional(field("arguments", $.module_argument_list)),
        optional(field("names", $.import_list)),
        ";",
      ),

    _export_directive: ($) =>
      seq(
        "#export",
        optional(seq(",", field("modifier", $.import_modifier))),
        field("path", $.string_literal),
        optional(field("arguments", $.module_argument_list)),
        optional(field("names", $.import_list)),
        ";",
      ),

    import_modifier: (_) => "hide",

    // Positional arguments precede named ones; both NAME=value and .NAME=value
    // are accepted. These arguments instantiate the module before selection.
    module_argument_list: ($) =>
      seq(
        "(",
        optional(seq(
          choice(
            seq(
              $._expression,
              repeat(seq(",", $._expression)),
              repeat(seq(",", $.module_named_argument)),
            ),
            seq($.module_named_argument, repeat(seq(",", $.module_named_argument))),
          ),
          optional(","),
        )),
        ")",
      ),

    module_named_argument: ($) =>
      seq(
        optional("."),
        field("name", $.identifier),
        "=",
        field("value", $._expression),
      ),

    // `#import "M"(args) {a, Class, Ns.member, '<->'}` brings in only the
    // listed names; a class brings its members, and `{}` imports instances only.
    import_list: ($) => seq("{", commaSep($._import_name), "}"),

    _import_name: ($) => choice($._import_simple_name, $.import_member),

    _import_simple_name: ($) =>
      choice($.identifier, $.quoted_operator, $.non_hygienic_identifier, $.code_splice_identifier),

    import_member: ($) =>
      seq(
        field("scope", $._import_simple_name),
        repeat1(seq(".", field("member", $._import_simple_name))),
      ),

    thread_local_declaration: ($) =>
      seq(
        "#thread_local",
        field(
          "declaration",
          alias($._thread_local_global_declaration, $.named_declaration),
        ),
      ),

    _thread_local_global_declaration: ($) =>
      seq(field("name", $.declaration_name), $.global_variable_declaration_tail),

    named_declaration: ($) =>
      seq(
        field("name", $.declaration_name),
        choice(
          seq("::", choice($._named_definition_body, $.constant_declaration_body)),
          seq(choice(":=", "::="), $._named_definition_body),
          seq(
            ":",
            optional(field("type", $._type)),
            choice(":", "::"),
            $._named_definition_body,
          ),
          $.global_variable_declaration_tail,
          $.typed_constant_declaration_tail,
        ),
      ),

    declaration_name: ($) =>
      choice(
        $.identifier,
        $._literal_name,
        $.quoted_operator,
        $.code_splice_identifier,
        $.non_hygienic_identifier,
      ),

    // `true` and `false` are ordinary names to the compiler, so they may be
    // declared (`true := 1;`) although an expression still reads the literal.
    _literal_name: ($) => prec(1, alias(choice("true", "false"), $.identifier)),


    _named_definition_body: ($) =>
      choice(
        $.qualified_import_declaration,
        $.qualified_export_declaration,
        $.library_declaration,
        $.function_pointer_type_declaration,
        $.typeclass_declaration,
        $.distinct_type_declaration,
        $.struct_declaration,
        $.enum_flags_declaration,
        $.enum_declaration,
        $.union_declaration,
        $.function_declaration,
      ),

    // A constant ends with `;`, unless its value is a braced body of its own:
    // a `#code { ... }` quote or a `#comptime { ... }` block.
    constant_declaration_body: ($) =>
      choice(
        prec(1, seq(
          field("value", choice(
            alias($._block_code_expression, $.code_expression),
            alias($._block_run_expression, $.run_expression),
          )),
          optional(";"),
        )),
        seq(
          field("value", choice(
            $._expression,
            alias($._code_declaration_quote, $.code_expression),
          )),
          ";",
        ),
      ),

    // `STEP :: #code slot := 1 #align 32;`: a quoted declaration, which a
    // constant's value is the place for, global or local; the `;` ends both.
    _code_declaration_quote: ($) =>
      seq(
        "#code",
        field("body", alias($._variable_declaration_body, $.variable_declaration)),
      ),

    global_variable_declaration_tail: ($) =>
      seq(
        choice(
          seq(choice("::=", ":="), $._variable_initializer),
          seq(
            ":",
            choice(
              seq(
                field("type", $._type),
                repeat($.variable_attribute),
                optional(seq(choice("=", ":="), $._variable_initializer)),
              ),
              seq(choice("=", ":="), $._variable_initializer),
            ),
          ),
        ),
        ";",
      ),

    typed_constant_declaration_tail: ($) =>
      seq(
        ":",
        optional(field("type", $._type)),
        choice(":", "::"),
        field("value", $._expression),
        ";",
      ),

    variable_attribute: ($) =>
      seq(
        field("directive", $.variable_attribute_directive),
        field("value", $._expression),
      ),

    variable_attribute_directive: (_) => choice("#align", "#link_section"),

    _variable_initializer: ($) =>
      prec.right(seq(field("value", $._expression), repeat($.variable_attribute))),

    qualified_import_declaration: ($) => prec(1, $._import_directive),

    qualified_export_declaration: ($) => $._export_directive,

    library_declaration: ($) =>
      seq(
        "#library",
        repeat(seq(",", field("modifier", $.library_modifier))),
        field("path", $.string_literal),
        ";",
      ),

    library_modifier: (_) => choice("system", "dyn", "static"),

    function_pointer_type_declaration: ($) =>
      seq(
        "#fn_ptr",
        field("parameters", $.fn_ptr_parameter_list),
        optional(seq($.arrow, field("return_type", $._type))),
        repeat(choice("#c_call", "#no_context", $.callconv_directive)),
        ";",
      ),

    fn_ptr_parameter_list: ($) =>
      seq("(", commaSep(choice($.fn_ptr_parameter, $.c_varargs_parameter)), ")"),

    fn_ptr_parameter: ($) =>
      seq(
        optional("noalias"),
        field("name", $.identifier),
        ":",
        field("type", $._type),
      ),

    // `#callconv(.Win64)`; the same `.Name` is a type argument in
    // `*Va_List(.Win64)`.
    callconv_directive: ($) =>
      seq("#callconv", "(", field("convention", $.calling_convention), ")"),

    calling_convention: ($) => seq(".", field("name", $.identifier)),

    // ------------------------------------------------------------------
    // Typeclasses, instances and inherent methods

    // A class chooses its instance by its arguments, so it has at least one
    // parameter (bugs 124). It is declared at the top level, where its
    // instances are, or in a `#code` quote for a top-level `#insert`; a body
    // declares none (bugs 75).
    typeclass_declaration: ($) =>
      seq(
        "typeclass",
        "(",
        commaSep1($.typeclass_parameter),
        ")",
        repeat(choice(
          $.derive_directive,
          $.minimal_directive,
          $.magic_directive,
          $.concept_directive,
        )),
        repeat($.where_clause),
        "{",
        repeat(choice(
          $.typeclass_method_signature,
          seq($.typeclass_associated_type, ";"),
          seq($.typeclass_associated_member, ";"),
          $.typeclass_requirement,
        )),
        optional(choice($.typeclass_associated_type, $.typeclass_associated_member)),
        "}",
      ),

    typeclass_parameter: ($) =>
      seq(
        optional(field("modifier", $.comptime_modifier)),
        field("name", $.identifier),
        ":",
        field("kind", $._type),
      ),

    typeclass_method_signature: ($) =>
      seq(
        field("name", $.declaration_name),
        "::",
        alias($._typeclass_function_declaration, $.function_declaration),
      ),

    // `Item :: type;`: the older spelling of an associated type. A `(` after
    // the `::` always starts a method, as in the compiler.
    typeclass_associated_type: ($) =>
      seq(
        field("name", $.declaration_name),
        "::",
        field("type", $._non_paren_type),
      ),

    // `Name: Kind;` / `Name: Kind : default;`: an associated member of any kind.
    typeclass_associated_member: ($) =>
      seq(
        field("name", $.declaration_name),
        ":",
        field("kind", $._type),
        optional(seq(":", field("default", $._expression))),
      ),

    // `#require [(params) [where e]] { ... }`: a requirement member that every
    // instance of the class meets.
    typeclass_requirement: ($) =>
      seq(
        "#require",
        optional(seq(
          field("parameters", $.parameter_list),
          optional(seq("where", field("condition", $._expression))),
        )),
        field("body", $.block),
      ),

    // `#concept` / `#concept(e)`: a structural class whose instances need no
    // members of their own.
    concept_directive: ($) =>
      seq("#concept", optional(seq("(", field("condition", $._expression), ")"))),

    derive_directive: ($) =>
      seq(
        "#derive",
        "(",
        commaSep1(choice($.identifier, alias($._declaration_path, $.named_type))),
        ")",
      ),

    minimal_directive: ($) =>
      seq("#minimal", "(", optional($.minimal_requirement), ")"),

    minimal_requirement: ($) =>
      seq($.minimal_conjunction, repeat(seq(alias($._pipe, "|"), $.minimal_conjunction))),

    minimal_conjunction: ($) =>
      seq($.minimal_atom, repeat(seq(",", $.minimal_atom))),

    minimal_atom: ($) =>
      choice(
        $.minimal_method,
        seq("(", $.minimal_requirement, ")"),
      ),

    minimal_method: ($) => choice($.identifier, $.quoted_operator),

    magic_directive: ($) => seq("#magic", field("name", $.string_literal)),

    distinct_type_declaration: ($) => seq($._distinct_type_body, ";"),

    _distinct_type_body: ($) =>
      seq(
        "distinct",
        field("underlying_type", $._type),
        repeat(field("derive", $.distinct_derive_directive)),
      ),

    // In a body the `;` after a local distinct type is optional.
    _nested_distinct_type_declaration: ($) =>
      prec.right(seq($._distinct_type_body, optional(";"))),

    distinct_derive_directive: ($) =>
      seq(
        "#derive",
        choice(
          seq("(", commaSep1(field("class", $._type)), ")"),
          seq(",", field("mode", alias("all", $.identifier))),
        ),
      ),

    // `Box($T) ::: instance Show where Show(T) { ... }`. The head is a type
    // pattern, read with the type rules.
    instance_declaration: ($) =>
      seq(
        field("target", $._type),
        $._instance_tail,
      ),

    _instance_tail: ($) =>
      seq(
        ":::",
        "instance",
        optional(alias($._bang, "!")),
        field("class", choice($.identifier, alias($._declaration_path, $.named_type))),
        repeat($.where_clause),
        "{",
        repeat(choice(
          $.instance_method,
          seq($.instance_associated_type, ";"),
        )),
        optional($.instance_associated_type),
        "}",
      ),

    instance_method: ($) =>
      seq(field("name", $.declaration_name), "::", $.function_declaration),

    // `Item :: str;`, and an associated value or associated function:
    // `BITS :: 4 * 2;`, `Output :: *T;`, `With :: [..]_;`. The compiler reads
    // the right side both ways; as everywhere a type is a value, it is an
    // expression here.
    instance_associated_type: ($) =>
      seq(
        field("name", $.declaration_name),
        "::",
        field("value", $._expression),
      ),

    inherent_declaration: ($) =>
      seq(
        field("target", $._type),
        $._inherent_tail,
      ),

    _inherent_tail: ($) =>
      seq(
        ":::",
        repeat($.where_clause),
        "{",
        repeat($.inherent_method),
        "}",
      ),

    inherent_method: ($) =>
      seq(
        field("name", $.identifier),
        "::",
        alias($._inherent_function_declaration, $.function_declaration),
      ),

    // ------------------------------------------------------------------
    // Aggregates

    struct_declaration: ($) =>
      seq(
        "struct",
        optional(field("parameters", $.type_header)),
        repeat($.struct_modifier),
        repeat($.where_clause),
        "{",
        repeat(choice($.struct_field, $.empty_field, $.nested_field_default)),
        "}",
      ),

    struct_modifier: ($) =>
      choice(
        "#c_call",
        "#packed",
        $.align_directive,
        $.derive_directive,
        $.magic_directive,
      ),

    // `#align N`, any constant expression, as on variables.
    align_directive: ($) => seq("#align", field("alignment", $._expression)),

    empty_field: ($) =>
      seq("#empty", ":", commaSep1(field("type", $._type)), ";"),

    // `x, y: f64 = 1;` declares each name with the type and the default.
    struct_field: ($) =>
      seq(
        optional("using"),
        optional(seq("#as", optional("using"))),
        commaSep1(field("name", $.identifier)),
        ":",
        field("type", $._type),
        optional(seq("=", field("default", $._expression))),
        ";",
      ),

    // `all = true;`, `style.margin.top = 2;`, `names[1] = "b";`: a default for
    // a field above it, or for a part of one.
    nested_field_default: ($) =>
      seq(
        field("field", $.identifier),
        repeat(
          choice(
            seq(".", field("field", $.identifier)),
            seq("[", field("index", $._expression), "]"),
          ),
        ),
        "=",
        field("default", $._expression),
        ";",
      ),

    // `struct(T: type, #comptime N: s32 = 64)`: the compile-time parameters
    // of a generic struct or union.
    type_header: ($) => seq("(", commaSep1($.type_header_parameter), ")"),

    type_header_parameter: ($) =>
      seq(
        optional("#comptime"),
        field("name", $.identifier),
        ":",
        field("type", $._type),
        optional(seq("=", field("default", $._expression))),
      ),

    enum_declaration: ($) =>
      seq(
        "enum",
        optional(field("backing_type", $._type)),
        repeat($.derive_directive),
        "{",
        repeat($.enum_variant),
        "}",
      ),

    enum_flags_declaration: ($) =>
      seq(
        "enum_flags",
        field("backing_type", $._type),
        repeat($.derive_directive),
        "{",
        repeat($.enum_variant),
        "}",
      ),

    enum_variant: ($) =>
      seq(
        field("name", $.identifier),
        optional(seq("::", optional("-"), field("value", choice($.integer_literal, $.char_literal)))),
        ";",
      ),

    // `union u8 { Eof :: 0; Ident: str :: 7; }`: an optional tag type, and
    // variants with an optional payload type and tag value.
    union_declaration: ($) =>
      seq(
        "union",
        optional(field("parameters", $.type_header)),
        // At most one tag type, with directives on either side.
        repeat($._union_directive),
        optional(seq(
          field("tag_type", choice($.named_type, $.generic_type)),
          repeat($._union_directive),
        )),
        repeat($.where_clause),
        "{",
        repeat($.union_field),
        "}",
      ),

    _union_directive: ($) => choice("#raw", $.derive_directive, $.magic_directive),

    union_field: ($) =>
      seq(
        optional(field("conversion", $.from_directive)),
        field("name", $.identifier),
        optional(seq(":", field("type", $._type))),
        optional(seq("::", optional("-"), field("tag", $.integer_literal))),
        ";",
      ),

    from_directive: (_) => "#from",

    // ------------------------------------------------------------------
    // Procedures

    function_declaration: ($) =>
      seq(field("parameters", $.parameter_list), functionTail($)),

    _inherent_function_declaration: ($) =>
      seq(
        field("parameters", alias($.inherent_parameter_list, $.parameter_list)),
        functionTail($),
      ),

    // A class method may be a bare signature.
    _typeclass_function_declaration: ($) =>
      seq(field("parameters", $.parameter_list), functionTail($, true)),

    parameter_list: ($) => seq("(", commaSep($._parameter), ")"),

    _parameter: ($) =>
      choice(
        $.parameter,
        $.comptime_parameter,
        $.empty_parameter,
        $.c_varargs_parameter,
      ),

    inherent_parameter_list: ($) =>
      seq(
        "(",
        optional(choice(
          seq($.receiver_parameter, optional(seq(",", commaSep($._parameter)))),
          commaSep1($._parameter),
        )),
        ")",
      ),

    // `#self`, `*#self` or `*const #self`, always the first parameter, after
    // any `using` and `noalias` modifiers.
    receiver_parameter: ($) =>
      seq(
        repeat(choice("using", "noalias")),
        optional(seq(alias($._single_pointer_prefix, "*"), optional("const"))),
        $.self_expression,
      ),

    parameter: ($) =>
      seq(
        repeat(choice("using", "noalias")),
        optional("#lazy"),
        choice(
          seq(
            field("name", $._binding_name),
            ":=",
            field("default", $._parameter_default),
          ),
          seq(
            field("name", $.binding_list),
            ":",
            field("type", choice($.variadic_type, $.forall_type, $._type)),
            optional(seq("=", field("default", $._parameter_default))),
          ),
        ),
      ),

    comptime_parameter: ($) =>
      seq(
        choice(
          seq("#comptime", optional("#lazy")),
          seq("#lazy", "#comptime"),
        ),
        field("name", $.binding_list),
        ":",
        field("type", choice($.forall_type, $._type)),
        optional(seq("=", field("default", $._parameter_default))),
      ),

    // `#empty: T, U`: compile-time parameters without names. Whether a comma
    // continues the list is decided by the `name:` after it, one token later.
    empty_parameter: ($) =>
      seq("#empty", ":", field("type", $._type), repeat(seq(",", field("type", $._type)))),

    c_varargs_parameter: ($) => prec(1, $._ellipsis),

    _parameter_default: ($) => choice($.caller_location_expression, $._expression),

    caller_location_expression: (_) => "#caller_location",

    // `a, b` at the start of a statement are names being declared, as in the
    // compiler; an expression statement ended by `,` is never a bare name.
    binding_list: ($) =>
      choice(
        prec(1, seq($._binding_name, repeat(seq(",", $._binding_name)))),
        $._literal_name,
      ),

    _binding_name: ($) =>
      choice(
        $.identifier,
        $.non_hygienic_identifier,
        $.code_splice_identifier,
        $.quoted_operator,
      ),

    // `...`, `...T`, `...Kit.Area`, `...Box(s64)`, `...$T`, `...(Show && Eq)`.
    variadic_type: ($) =>
      prec.right(seq(
        $._ellipsis,
        optional(choice(
          $.identifier,
          alias($._declaration_path, $.named_type),
          $.generic_type,
          alias($._value_binder, $.generic_type_variable),
          $.variadic_constraint,
        )),
      )),

    variadic_constraint: ($) =>
      seq(
        "(",
        $._variadic_class,
        repeat(seq(alias($._and_operator, "&&"), $._variadic_class)),
        ")",
      ),

    _variadic_class: ($) =>
      choice($.identifier, alias($._declaration_path, $.named_type)),

    _function_modifier: ($) =>
      choice(
        $.operator_directive,
        $.expand_directive,
        $.callconv_directive,
        $.inline_directive,
        "#c_call",
        "#no_context",
        "#dump",
        "#must",
        "#returns_twice",
      ),

    _bodyless_modifier: ($) => choice($.magic_directive, $.foreign_directive),

    expand_directive: ($) =>
      seq("#expand", optional(seq(",", field("mode", alias("expression", $.identifier))))),

    inline_directive: ($) =>
      seq("#inline", optional(seq(",", field("mode", $.inline_modifier)))),

    inline_modifier: (_) => choice("always", "never"),

    operator_directive: ($) =>
      seq(
        "#operator",
        "(",
        field("mode", $.identifier),
        optional(seq(",", field("level", $.integer_literal))),
        optional(seq(",", field("modifier", $.operator_try_modifier))),
        ")",
      ),

    operator_try_modifier: ($) => seq("try", "(", field("target", $.identifier), ")"),

    foreign_directive: ($) =>
      prec.right(seq(
        "#foreign",
        field("library", choice(
          $.identifier,
          alias($._declaration_path, $.qualified_name),
          $.string_literal,
        )),
        optional(field("symbol", $.string_literal)),
      )),

    // `where e` and the compile-time block `where { ... }`. It decides only
    // whether the declaration applies, so it names nothing: the compiler
    // refuses `where N :: e`.
    where_clause: ($) =>
      seq(
        "where",
        choice(
          field("body", $.block),
          field("condition", $._expression),
        ),
      ),

    // ------------------------------------------------------------------
    // Statements

    // Inside a `#code` quote the compiler takes a body's last statement
    // without its `;`. A block cannot tell it is quoted, so it takes only the
    // form quotes use there, a spliced call (`{ ``arm(selected) }`); the
    // quote's own braces take any statement (`code_block`).
    block: ($) => $._block_body,

    _block_body: ($) =>
      seq(
        "{",
        repeat($._statement),
        optional(alias($._splice_tail, $.expression_statement)),
        "}",
      ),

    // `'name: { ... }`, a block that `break :'name` leaves. Where a value is
    // expected, `break :'name value` gives the block its value.
    _labeled_block: ($) => seq($._label_definition, $._block_body),

    _splice_tail: ($) => prec.right($._splice_chain),

    // Its rules tie with the postfix ones, so both readings stay alive until
    // the `}` or the `;` decides (see `conflicts`).
    _splice_chain: ($) =>
      prec(PREC.postfix, choice(
        $.code_splice_identifier,
        alias($._splice_member, $.postfix_expression),
        alias($._splice_call, $.postfix_expression),
      )),

    _splice_member: ($) =>
      prec.left(PREC.postfix, seq(
        field("object", $._splice_chain),
        ".",
        field("field", choice($.identifier, $.code_splice_identifier)),
      )),

    _splice_call: ($) =>
      prec.left(PREC.postfix, seq(
        field("function", $._splice_chain),
        field("arguments", $.argument_list),
      )),

    // A quote's last statement without its `;`.
    _statement_tail: ($) =>
      choice(
        alias($._expression_tail, $.expression_statement),
        alias($._assignment_tail, $.assignment_statement),
        alias($._return_tail, $.return_statement),
        alias($._variable_declaration_body, $.variable_declaration),
      ),

    _expression_tail: ($) => prec.right($._expression),

    _assignment_tail: ($) =>
      prec.right(PREC.assignment + 1, seq(
        field("left", $._expression),
        field("operator", choice("=", $.assignment_operator)),
        field("right", $._expression),
      )),

    _return_tail: ($) =>
      prec.right(PREC.statement, seq("return", commaSep1($._expression))),

    _statement: ($) =>
      choice(
        $.nested_declaration,
        $.variable_declaration,
        $.block,
        alias($._labeled_block, $.block),
        $.temp_scope_statement,
        $.inline_bytes_statement,
        $.inline_asm_statement,
        $.label_statement,
        $.return_statement,
        $.caller_return_statement,
        $.break_statement,
        $.continue_statement,
        $.while_statement,
        $.for_statement,
        $.inline_statement,
        $.try_defer_statement,
        $.defer_statement,
        $.caller_defer_statement,
        $.using_statement,
        $.switch_statement,
        $.if_statement,
        $.push_context_statement,
        $.push_allocator_statement,
        $.static_if_statement,
        $.assert_statement,
        $.insert_statement,
        $.compile_error_statement,
        $.falling_statement,
        $.assignment_statement,
        $.expression_statement,
      ),

    // A local procedure or type. Its name shares the binding-list rule of a
    // variable declaration, so the two need not be told apart before `::`.
    // A class is no local declaration (bugs 75); a `#code` quote's own
    // statements may declare one (`_code_typeclass_declaration`).
    nested_declaration: ($) =>
      seq(
        field("name", alias($.binding_list, $.declaration_name)),
        "::",
        choice(
          $.function_pointer_type_declaration,
          alias($._nested_distinct_type_declaration, $.distinct_type_declaration),
          $.struct_declaration,
          $.enum_flags_declaration,
          $.enum_declaration,
          $.union_declaration,
          $.function_declaration,
        ),
      ),

    variable_declaration: ($) => seq($._variable_declaration_body, ";"),

    _variable_declaration_body: ($) =>
      prec.right(seq(
        field("name", $.binding_list),
        choice(
          seq(choice("::=", ":="), $._variable_initializer),
          seq("::", choice(
            $._variable_initializer,
            field("value", alias($._code_declaration_quote, $.code_expression)),
          )),
          seq(
            ":",
            choice(
              seq(
                field("type", $._type),
                repeat($.variable_attribute),
                optional(seq(choice(":=", "=", "::", ":"), $._variable_initializer)),
              ),
              seq(choice(":=", "=", "::", ":"), $._variable_initializer),
            ),
          ),
        ),
      )),

    // `x += 1;` is an assignment statement, not an expression statement.
    assignment_statement: ($) =>
      prec(PREC.assignment + 1, seq(
        field("left", $._expression),
        field("operator", choice("=", $.assignment_operator)),
        field("right", $._expression),
        ";",
      )),

    assignment_expression: ($) =>
      prec.right(PREC.assignment, seq(
        field("left", $._expression),
        field("operator", $.assignment_operator),
        field("right", $._expression),
      )),

    // A statement-level `#comptime { ... }` and `#pattern p := e else { ... }`
    // end at their closing brace; a `;` after them is optional.
    expression_statement: ($) =>
      choice(
        seq($._expression, choice(";", ",")),
        prec(PREC.statement, seq(
          choice(
            alias($._block_run_expression, $.run_expression),
            $.pattern_binding_expression,
          ),
          optional(";"),
        )),
      ),

    temp_scope_statement: ($) => seq("#temp_scope", field("body", $.block)),

    inline_bytes_statement: ($) =>
      prec.right(seq("#bytes", field("value", $._expression), optional(";"))),

    // `'retry;`, a position that `goto` jumps to.
    label_statement: ($) => prec(1, seq($.label, ";")),

    // `'name:` before a block or a loop names it for `break :'name` and
    // `continue :'name`. As in the compiler, its `:` is one only where a
    // block, `while`, `for` or `#inline` follows it.
    _label_definition: ($) => seq(field("label", $.label), alias($._label_colon, ":")),

    return_statement: ($) =>
      prec(PREC.statement, seq(
        "return",
        optional(choice(
          commaSep1($._expression),
          alias($._code_declaration_quote, $.code_expression),
        )),
        ";",
      )),

    caller_return_statement: ($) =>
      seq("`return", optional(commaSep1($._expression)), ";"),

    break_statement: ($) => prec.right(PREC.statement, seq($._break_body, optional(";"))),

    continue_statement: ($) =>
      prec.right(PREC.statement, seq($._continue_body, optional(";"))),

    // `break`, `break value`, `break :'outer` and `break :'outer value`. As in
    // the compiler, an expression after a `break` is its value, so a `break`
    // without its `;` takes the start of the next line as one.
    _break_body: ($) =>
      prec.right(seq(
        "break",
        optional($._jump_label),
        optional(field("value", $._expression)),
      )),

    _continue_body: ($) => seq("continue", optional($._jump_label)),

    // The block or loop a `break` or `continue` names: `:'outer`.
    _jump_label: ($) => seq(alias($._jump_colon, ":"), field("label", $.label)),

    // The statement after the condition of an `if` or the head of a loop. The
    // single `if` of `#code` does without the token, which would add an eighth
    // to the parse table there.
    _body: ($) => choice($._statement, seq($._import_ahead, $._statement)),

    while_statement: ($) => seq(optional($._label_definition), $._while_loop),

    _while_loop: ($) => seq($._while_head, field("body", $._body)),

    _while_head: ($) => seq("while", field("condition", $._expression)),

    for_statement: ($) => seq(optional($._label_definition), $._for_loop),

    _for_loop: ($) => seq($._for_head, field("body", $._body)),

    _for_head: ($) =>
      seq(
        "for",
        optional(field("direction", alias($._less, $.operator))),
        optional(seq(":", field("expansion", choice(
          $.identifier,
          alias($._declaration_path, $.qualified_name),
        )))),
        optional(seq(
          optional(field("mode", alias($._single_pointer_prefix, $.for_pointer_binder))),
          field("name", $.identifier),
          optional(seq(",", field("index", $.identifier))),
          ":",
        )),
        field("value", $._expression),
      ),

    inline_statement: ($) => seq(optional($._label_definition), $._inline_loop),

    // In a switch's case list and among a struct literal's fields, an inline
    // loop generates arms or fields, and takes no label.
    _inline_loop: ($) =>
      seq(
        "#inline",
        field("statement", choice(
          alias($._while_loop, $.while_statement),
          alias($._for_loop, $.for_statement),
        )),
      ),

    try_defer_statement: ($) =>
      seq("#try", "defer", field("statement", $._statement)),

    defer_statement: ($) => seq("defer", field("statement", $._statement)),

    caller_defer_statement: ($) => seq("`defer", field("statement", $._statement)),

    using_statement: ($) =>
      prec.right(seq("using", field("name", $.identifier), optional(";"))),

    if_statement: ($) =>
      prec.right(seq(
        "if",
        field("condition", $._expression),
        field("consequence", $._body),
        optional(seq("else", field("alternative", $._statement))),
      )),

    // Every switch, runtime or static, is spelled `subject == { ... }`.
    switch_statement: ($) =>
      seq(
        "if",
        optional(field("modifier", $.partial_directive)),
        choice(
          field("subject", $._expression),
          seq("#pattern", optional(field("subject", $._expression))),
        ),
        field("operator", $._switch_operator),
        $._pattern_switch_body,
      ),

    _pattern_switch_body: ($) =>
      seq(
        "{",
        repeat(choice(
          $.pattern_case_clause,
          $.default_clause,
          alias($._inline_loop, $.inline_statement),
        )),
        "}",
      ),

    partial_directive: (_) => "#partial",

    _switch_operator: ($) => alias($._equality_operator, $.operator),

    pattern_case_clause: ($) =>
      prec.right(seq($._pattern_case_head, repeat($._statement))),

    _pattern_case_head: ($) =>
      seq(
        "case",
        commaSep1(field("value", choice($.pattern_arm_block, $._expression))),
        optional(seq("if", field("guard", $._expression))),
        ";",
      ),

    // A `case` arm quoted to be spliced into a switch; its last statement
    // may leave out the `;`, as in the quote around it.
    _code_case_clause: ($) =>
      prec.right(seq(
        $._pattern_case_head,
        repeat($._statement),
        optional($._statement_tail),
      )),

    case_clause: ($) =>
      prec.right(seq(
        "case",
        commaSep1(field("value", $._expression)),
        ";",
        repeat($._statement),
      )),

    // `else;` arrives from the scanner, so an `if` that ends just before it
    // does not take it as its own `else`.
    default_clause: ($) =>
      prec.right(seq(alias($._switch_else, "else"), ";", repeat($._statement))),

    static_if_statement: ($) =>
      prec.right(seq(
        "#if",
        field("condition", $._expression),
        choice(
          seq(
            field("operator", $._switch_operator),
            "{",
            repeat(choice($.case_clause, $.default_clause)),
            "}",
          ),
          seq(
            field("consequence", $._body),
            optional(seq("else", field("alternative", $._statement))),
          ),
        ),
      )),

    push_context_statement: ($) =>
      seq(
        "#push_context",
        choice(
          field("body", $.block),
          seq(field("value", $._expression), field("body", $._body)),
        ),
      ),

    push_allocator_statement: ($) =>
      prec.right(seq(
        "#push_allocator",
        "(",
        field("value", $._expression),
        ")",
        optional(";"),
      )),

    assert_statement: ($) =>
      prec.right(seq(
        "#assert",
        optional(field("modifier", $.comptime_modifier)),
        field("condition", $._expression),
        optional(seq(",", field("message", $._expression))),
        optional(";"),
      )),

    comptime_modifier: (_) => token(prec(3, "#comptime")),

    insert_statement: ($) =>
      choice(
        prec.right(PREC.statement, seq("#insert", $._insert_operand, optional(";"))),
        // `#insert #code ``NAME := 41;`: a quoted declaration.
        seq("#insert", field("value", alias($._code_declaration_quote, $.code_expression)), ";"),
      ),

    _insert_operand: ($) =>
      seq(
        optional($.insert_scope),
        field(
          "value",
          choice(
            alias($._insert_run_expression, $.run_expression),
            $._expression,
          ),
        ),
      ),

    insert_scope: ($) =>
      seq(",", "scope", "(", optional(field("environment", $._expression)), ")"),

    _insert_run_expression: ($) =>
      choice(
        seq($.arrow, field("type", $._type), field("body", $.block)),
        field("body", $.block),
      ),

    compile_error_statement: ($) =>
      prec.right(seq("#compile_error", field("message", $._expression), optional(";"))),

    falling_statement: (_) => prec.right(seq("#falling", optional(";"))),

    inline_asm_statement: ($) =>
      prec.right(choice(
        seq("#asm", field("body", $.structured_asm_body), optional(";")),
        seq(
          "#asm",
          field("template", choice($._expression, $.multiline_string_literal)),
          optional($.asm_operands),
          optional(";"),
        ),
      )),

    structured_asm_body: ($) =>
      seq(
        "{",
        field("template", $.multiline_string_literal),
        repeat(field("operand", choice($.structured_asm_input_operand, $.structured_asm_output_operand))),
        optional(field("clobbers", $.structured_asm_clobber_clause)),
        "}",
      ),

    structured_asm_input_operand: ($) =>
      seq(
        field("name", $.identifier),
        ":",
        field("direction", alias("in", $.asm_operand_direction)),
        "(",
        field("constraint", $.structured_asm_constraint),
        ")",
        optional(seq("=", field("value", $._expression))),
        ";",
      ),

    structured_asm_output_operand: ($) =>
      seq(
        field("name", $.identifier),
        ":",
        field("direction", $.asm_operand_direction),
        "(",
        field("constraint", $.structured_asm_constraint),
        optional(seq(",", field("flag", $.structured_asm_operand_flag))),
        ")",
        optional(seq("=", field("target", $.identifier))),
        ";",
      ),

    asm_operand_direction: (_) => choice("out", "inout"),

    structured_asm_constraint: ($) =>
      choice(
        field("kind", $.structured_asm_constraint_kind),
        seq("fixed", "(", field("register", $.identifier), ")"),
      ),

    structured_asm_constraint_kind: (_) =>
      choice(
        ".Register",
        ".Byte_Register",
        ".Floating_Register",
        ".Vector_Register",
        ".Predicate_Register",
        ".Memory",
        ".Immediate",
        ".Constant",
        ".Address",
        ".Register_Or_Memory",
        ".Register_Or_Immediate",
        ".Register_Memory_Or_Immediate",
        ".Any",
      ),

    structured_asm_operand_flag: (_) => ".Early_Clobber",

    structured_asm_clobber_clause: ($) =>
      seq(
        "clobber",
        ":",
        sep1(choice($.identifier, $.structured_asm_clobber_kind), ","),
        ";",
      ),

    structured_asm_clobber_kind: (_) => choice(".Memory", ".Condition_Codes"),

    asm_operands: ($) =>
      prec.right(seq(
        ":",
        optional($.asm_output_list),
        optional(seq(":", optional($.asm_input_list))),
        optional(seq(":", optional($.asm_clobber_list))),
      )),

    asm_output_list: ($) => prec.right(commaSep1($.asm_output_operand)),
    asm_input_list: ($) => prec.right(commaSep1($.asm_input_operand)),
    asm_clobber_list: ($) => prec.right(commaSep1($.string_literal)),

    asm_output_operand: ($) =>
      seq(
        field("kind", choice("out", "inout")),
        "(",
        field("constraint", $.string_literal),
        ",",
        field("target", $.identifier),
        ")",
      ),

    asm_input_operand: ($) =>
      seq(
        "in",
        "(",
        field("constraint", $.string_literal),
        ",",
        field("value", $._expression),
        ")",
      ),

    // ------------------------------------------------------------------
    // Expressions

    _expression: ($) =>
      choice(
        $.assignment_expression,
        $.range_expression,
        $.binary_expression,
        alias($._suffix_expression, $.postfix_expression),
        $.insert_expression,
        $.pattern_test_expression,
        $.pattern_quote_expression,
        $.pattern_binding_expression,
        $.return_expression,
        $.break_expression,
        $.continue_expression,
        $.ifx_expression,
        // Where an expression may end before another begins (`if c stmt`,
        // `ifx c a else b`), an operator after the first continues it, as
        // the compiler reads it.
        prec(1, $._unary_operand),
      ),

    // A prefix operator's operand: a prefix or postfix expression with no
    // infix operator at its top. The grammar's levels, not precedence,
    // decide what a prefix takes, as in the compiler's `parse_unary`.
    _unary_operand: ($) =>
      choice(
        $.unary_expression,
        // `?==LIMIT`: a present option holding a constant.
        $.constant_pattern,
        $.cast_expression,
        $.run_expression,
        $.try_expression,
        $.postfix_expression,
        $._primary_expression,
        // Where a statement may begin, a block or loop is the statement, as
        // in the compiler.
        prec(-1, alias($._labeled_block, $.block)),
        $.while_expression,
        $.for_expression,
      ),

    // `x 'op'` and `x++`: a suffix spelled like an infix operator. It takes
    // the expression before it at the infix operators' precedence, so the
    // token after it decides between the two readings.
    _suffix_expression: ($) =>
      prec.left(PREC.operator, seq(
        field("argument", $._expression),
        field("operator", choice($.quoted_operator, $.suffix_operator)),
      )),

    // `a..b`, the open `a..` and `..b`, and the full range `..`.
    range_expression: ($) =>
      choice(
        // The end is taken whenever one follows: `for i: 0..n stmt`.
        prec.right(PREC.range, seq(
          field("start", $._expression),
          field("operator", $.range_operator),
          optional(field("end", $._expression)),
        )),
        // `..` is a prefix operator to the compiler: `..n - 1` is `(..n) - 1`.
        prec.right(seq(
          field("operator", $.range_operator),
          optional(field("end", $._unary_operand)),
        )),
      ),

    binary_expression: ($) =>
      choice(
        binary($, PREC.or, alias($._or_operator, $.operator)),
        binary($, PREC.and, alias($._and_operator, $.operator)),
        binary($, PREC.equality, choice(
          alias($._equality_operator, $.operator),
          alias($._not_equal, $.operator),
        )),
        binary($, PREC.ordering, alias($._ordering_operator, $.operator)),
        binary($, PREC.bit_or, alias($._pipe, $.operator)),
        ...tightOperators($).map(([level, operator]) => binary($, level, operator)),
      ),

    // Operators of the program's own, and the standard spellings the Prelude
    // gives no infix level: `E![]u8` written as a value, `a ** b`.
    _binary_operator: ($) =>
      choice(
        $.operator,
        alias($._bang, $.operator),
        alias($._double_bang, $.operator),
        alias($._tilde, $.operator),
        alias($._double_star, $.operator),
        alias($.suffix_operator, $.operator),
        $.quoted_operator,
      ),

    unary_expression: ($) =>
      choice(
        seq(field("operator", $._prefix_operator), field("argument", $._unary_operand)),
        // `*const T`, `*volatile T` and `*#align 16 T` written where a type
        // is a value.
        seq(
          field("operator", alias($._pointer_prefix, $.prefix_operator)),
          $._pointer_attributes,
          field("argument", $._unary_operand),
        ),
      ),

    _prefix_operator: ($) =>
      choice(
        alias($._bang, $.prefix_operator),
        alias($._double_bang, $.prefix_operator),
        alias($._plus, $.prefix_operator),
        alias($._tilde, $.prefix_operator),
        alias($._question, $.prefix_operator),
        alias($._negative_operator, $.prefix_operator),
        alias($._pointer_prefix, $.prefix_operator),
        alias($._ampersand, $.prefix_operator),
        alias($._and_operator, $.prefix_operator),
        alias($._reference_prefix, $.prefix_operator),
      ),

    // `== value` in a pattern: compare with a value instead of binding a name.
    // The compiler reads the value up to the next `|`, which separates
    // alternatives (`== n * 3 | == m`); here it takes the operators tighter
    // than `|`. Its operand rule is its own, so that where an infix `==` could
    // stand instead (`if x == .A && y`), the operand's reduction decides for
    // the infix reading, the one that takes `_expression`'s precedence.
    constant_pattern: ($) =>
      prec.left(PREC.bit_or, seq(
        field("operator", alias($._equality_operator, $.constant_pattern_operator)),
        field("value", $._constant_operand),
      )),

    _constant_operand: ($) =>
      choice($._unary_operand, alias($._constant_binary, $.binary_expression)),

    _constant_binary: ($) =>
      choice(...tightOperators($).map(([level, operator]) =>
        prec.left(level, seq(
          field("left", $._constant_operand),
          field("operator", operator),
          field("right", $._constant_operand),
        )))),

    // `cast(T) e`, and `cast,pun,const(T) e` naming what the conversion may
    // do beyond a plain cast.
    cast_expression: ($) =>
      choice(
        seq(
          "cast",
          repeat(seq(",", field("modifier", $.cast_modifier))),
          "(",
          field("type", $._type),
          ")",
          field("value", $._whole_operand),
        ),
        seq("acast", field("value", $._whole_operand)),
      ),

    // After a cast and `#comptime`, an `ifx` and an `#insert` may stand
    // without parentheses; each takes all that follows.
    _whole_operand: ($) =>
      choice($._unary_operand, $.ifx_expression, $.insert_expression),

    cast_modifier: (_) => choice("const", "volatile", "align", "pun", "addr"),

    run_expression: ($) =>
      choice($._block_run_expression, $._value_run_expression),

    _block_run_expression: ($) =>
      seq(
        "#comptime",
        choice(
          seq($.arrow, field("type", $._type), field("body", $.block)),
          field("body", $.block),
        ),
      ),

    _value_run_expression: ($) => seq("#comptime", field("value", $._whole_operand)),

    try_expression: ($) =>
      seq("#try", "{", field("value", $._expression), "}"),

    // The operand of `#insert` is a whole expression, as in the compiler.
    insert_expression: ($) =>
      prec.right(PREC.range - 1, seq("#insert", $._insert_operand)),

    return_expression: ($) =>
      prec.right(seq("return", optional(field("value", $._expression)))),

    break_expression: ($) => $._break_body,

    continue_expression: ($) => $._continue_body,

    // A loop where a value is expected, as in Zig: `for x: xs { ... } else -1`.
    // A `break` of the loop gives its value, and `else` gives it when the loop
    // ends without one. The body is a block.
    while_expression: ($) =>
      prec.right(-1, seq(
        optional($._label_definition),
        optional("#inline"),
        $._while_head,
        field("body", $.block),
        optional($._loop_else),
      )),

    for_expression: ($) =>
      prec.right(-1, seq(
        optional($._label_definition),
        optional("#inline"),
        $._for_head,
        field("body", $.block),
        optional($._loop_else),
      )),

    // One rule for every loop expression's `else`, so that their values share
    // parse states.
    _loop_else: ($) => prec.right(-1, seq("else", field("alternative", $._expression))),

    // `#pattern p = e` and `#pattern { p = e; q = f }` test; `#pattern p`
    // alone is a pattern value; `#pattern p := e else { ... }` binds or leaves.
    pattern_test_expression: ($) =>
      prec(PREC.unary, seq(
        "#pattern",
        choice(
          field("arms", $.pattern_arm_block),
          field("arm", $.pattern_arm),
        ),
      )),

    pattern_quote_expression: ($) =>
      prec.right(seq("#pattern", field("pattern", $._expression))),

    pattern_binding_expression: ($) =>
      seq(
        "#pattern",
        field("pattern", $._expression),
        ":=",
        field("value", $._expression),
        "else",
        field("alternative", $.block),
      ),

    pattern_arm_block: ($) =>
      seq("{", repeat(seq($.pattern_arm, optional(choice(";", ",")))), "}"),

    // An arm's value stops before `&&`, `||` and `..`, which continue the
    // condition the test stands in (see `PREC.pattern_arm`).
    pattern_arm: ($) =>
      prec(PREC.pattern_arm, seq(
        field("pattern", $._expression),
        "=",
        field("value", $._expression),
      )),

    ifx_expression: ($) =>
      prec.right(choice(
        seq(
          "ifx",
          field("condition", $._expression),
          optional(choice($._import_ahead, $._ifx_value_ahead)),
          field("consequence", $._expression),
          "else",
          field("alternative", $._expression),
        ),
        seq(
          "ifx",
          choice(
            field("subject", $._expression),
            seq("#pattern", optional(field("subject", $._expression))),
          ),
          field("operator", $._switch_operator),
          $._pattern_switch_body,
        ),
      )),

    postfix_expression: ($) =>
      prec.left(PREC.postfix, choice(
        seq(field("function", $._postfix_operand), field("arguments", $.argument_list)),
        seq(field("object", $._postfix_operand), field("index", $.index_suffix)),
        seq(
          field("object", $._postfix_operand),
          ".",
          field("field", choice(
            $.identifier,
            $.code_splice_identifier,
            $.quoted_operator,
            alias($._tuple_index, $.integer_literal),
          )),
        ),
        seq(
          field("object", $._postfix_operand),
          ".",
          "cast",
          repeat(seq(",", field("modifier", $.cast_modifier))),
          "(",
          field("type", $._type),
          ")",
        ),
        seq(field("object", $._postfix_operand), ".", "acast"),
        seq(field("object", $._postfix_operand), choice(".*", ".&", ".&!")),
        seq(field("procedure", $._postfix_operand), field("label", $.nonlocal_label_suffix)),
        // `Point.{ ... }`, `Box(s64).{ ... }`, and the typed array `Pair.[ ... ]`;
        // `[2]s32.[1, 2]` types the literal with the whole bracket type.
        prec.left(PREC.typed_literal, seq(
          field("type", $._postfix_operand),
          field("literal", choice($.struct_literal, $.array_literal)),
        )),
        // Fixity is declared in source. An operator before a delimiter is a
        // suffix only when a binary expression cannot take it.
        prec.dynamic(-1, seq(
          field("argument", $._postfix_operand),
          field("operator", alias($._symbolic_suffix_operator, $.suffix_operator)),
        )),
        seq(field("argument", $._postfix_operand), field("operator", $.try_operator)),
      )),

    // An operand followed by `(`, `[` or `.` takes it as its own suffix, as in
    // the compiler: `if f (x) ...` calls `f`.
    _postfix_operand: ($) =>
      prec(PREC.postfix, choice($.postfix_expression, $._primary_expression)),

    argument_list: ($) =>
      seq(
        "(",
        commaSep(choice($.named_argument, $.variadic_argument, $._expression)),
        ")",
      ),

    variadic_argument: ($) => seq(field("value", $._expression), $._ellipsis),

    named_argument: ($) =>
      seq(
        ".",
        field("name", choice($.identifier, $.code_splice_identifier)),
        "=",
        field("value", $._expression),
        optional($._ellipsis),
      ),

    index_suffix: ($) => seq("[", field("value", $._expression), "]"),

    // `worker,,'entry` and `worker,,entry` name a label inside a procedure.
    nonlocal_label_suffix: ($) =>
      seq(",,", field("name", choice(
        $.label,
        $.identifier,
        $.non_hygienic_identifier,
        $.code_splice_identifier,
      ))),

    _primary_expression: ($) =>
      choice(
        $.integer_literal,
        $.float_literal,
        $.char_literal,
        $.string_literal,
        $.c_string_literal,
        $.byte_string_literal,
        $.string_block,
        $.boolean_literal,
        $.null_literal,
        $.label_none_literal,
        $.label,
        $.context_expression,
        $.self_expression,
        $.self_type,
        $.never_type,
        $.context_type,
        $.source_location_expression,
        $.code_expression,
        $.lambda_expression,
        $.tuple_literal,
        $.shorthand_member_expression,
        $.array_literal,
        $.struct_literal,
        $.simd_literal,
        $.matrix_literal,
        alias($._array_type_value, $.array_type),
        alias($._many_pointer_type_value, $.many_pointer_type),
        $.quoted_operator,
        $.non_hygienic_identifier,
        $.code_splice_identifier,
        alias($._value_binder, $.generic_type_variable),
        $.identifier,
        $.import_expression,
        $.parenthesized_expression,
        $.pattern_rest,
      ),

    // `(#import "M").X` names a declaration of the module, and `#import "M"`
    // is the module as a value.
    import_expression: ($) =>
      prec.right(seq(
        "#import",
        field("module", $.string_literal),
        optional(field("arguments", $.module_argument_list)),
      )),

    // `Kit.Area` and `(#import "kit.glo").Area` where only a declaration's
    // name goes: a class, a foreign library, the macro of a `for`.
    _declaration_path: ($) =>
      prec.right(seq(
        choice($.identifier, alias($._module_in_parentheses, $.parenthesized_expression)),
        repeat1(prec(PREC.postfix, seq(".", $.identifier))),
      )),

    _module_in_parentheses: ($) => seq("(", $.import_expression, ")"),

    // `$T` read as a value: a binder's name in a pattern or an argument.
    _value_binder: ($) => seq("$", field("name", $.identifier)),

    parenthesized_expression: ($) => seq("(", $._expression, ")"),

    code_expression: ($) =>
      prec(1, seq("#code", field("body", choice($.code_block, $._code_single_statement)))),

    _block_code_expression: ($) => seq("#code", field("body", $.code_block)),

    // A quote's braces hold statements, `case` arms to splice into a switch,
    // and class, instance and inherent declarations. The head of a quoted
    // instance is read as an expression, which a statement could also start
    // with.
    code_block: ($) =>
      seq(
        "{",
        repeat(choice(
          $._statement,
          alias($._code_case_clause, $.pattern_case_clause),
          alias($._code_typeclass_declaration, $.nested_declaration),
          alias($._code_instance_declaration, $.instance_declaration),
          alias($._code_inherent_declaration, $.inherent_declaration),
          // For a top-level `#insert`: `#code { #thread_local N: s64 = 1; }`.
          $.thread_local_declaration,
        )),
        optional($._statement_tail),
        "}",
      ),

    // A quoted class is declared where the quote is inserted, which may be
    // the top level, with its instances beside it. Code inserted into a body
    // cannot declare one; the checker says so (bugs 75).
    _code_typeclass_declaration: ($) =>
      seq(
        field("name", alias($.binding_list, $.declaration_name)),
        "::",
        $.typeclass_declaration,
      ),

    _code_instance_declaration: ($) =>
      seq(field("target", choice($._expression, alias($._head_tuple, $.tuple_type))), $._instance_tail),

    _code_inherent_declaration: ($) =>
      seq(field("target", $._expression), $._inherent_tail),

    _head_tuple: ($) =>
      seq("(", $._expression, repeat1(seq(",", $._expression)), optional(","), ")"),

    // `#code statement` quotes one statement wherever an expression may stand.
    // The statement extends as far as it can, so `#code count == 2` quotes the
    // comparison, and the enclosing construct takes the terminator.
    _code_single_statement: ($) =>
      prec.right(-1, choice(
        alias($._code_single_if, $.if_statement),
        alias($._code_single_switch, $.switch_statement),
        alias($._code_single_static_switch, $.static_if_statement),
        alias($._expression_tail, $.expression_statement),
      )),

    _code_single_if: ($) =>
      prec.right(seq(
        "if",
        field("condition", $._expression),
        field("consequence", alias($._expression_tail, $.expression_statement)),
      )),

    // A switch quoted whole: `#code if n == { case 1; ...; }`. The statements of
    // its arms have their own `;`.
    _code_single_switch: ($) =>
      seq(
        "if",
        field("subject", $._expression),
        field("operator", $._switch_operator),
        $._pattern_switch_body,
      ),

    _code_single_static_switch: ($) =>
      seq(
        "#if",
        field("condition", $._expression),
        field("operator", $._switch_operator),
        "{",
        repeat(choice($.case_clause, $.default_clause)),
        "}",
      ),

    // A lambda with a written result type has a block body, as the compiler
    // requires; otherwise the body may be one expression.
    lambda_expression: ($) =>
      prec.right(seq(
        field("parameters", $.lambda_parameter_list),
        choice(
          seq(
            $.arrow,
            field("return_type", $._type),
            repeat(field("capture", choice($.lambda_capture_list, $.mutable_directive))),
            field("body", $.block),
          ),
          seq(
            repeat(field("capture", choice($.lambda_capture_list, $.mutable_directive))),
            field("body", choice($.block, $._expression)),
          ),
        ),
      )),

    lambda_parameter_list: ($) =>
      prec.right(choice(
        alias($._or_operator, "||"),
        seq(alias($._pipe, "|"), commaSep($.lambda_parameter), alias($._pipe, "|")),
      )),

    // After an expression, `| x |` is bitwise or, as in the compiler; a
    // lambda starts only where no operator could.
    lambda_parameter: ($) =>
      prec(-1, seq(
        optional("noalias"),
        field("name", $.identifier),
        optional(seq(":", field("type", $._type))),
      )),

    // `#capture(x, &y, n = e, #self, &#self, =, &)`, as C++ captures.
    lambda_capture_list: ($) =>
      seq("#capture", "(", commaSep($.lambda_capture), ")"),

    lambda_capture: ($) =>
      choice(
        field("default", choice("=", "&")),
        seq(optional(field("mode", "&")), field("name", choice($.identifier, $.self_expression))),
        seq(field("name", $.identifier), "=", field("value", $._expression)),
      ),

    mutable_directive: (_) => "#mutable",

    string_block: ($) =>
      prec.right(seq(
        "#string",
        repeat(seq(",", field("modifier", $.string_modifier))),
        repeat1($.multiline_string_line),
      )),

    string_modifier: (_) => choice("oneline", "escape"),

    multiline_string_literal: ($) => prec.right(repeat1($.multiline_string_line)),

    shorthand_member_expression: ($) =>
      seq(".", field("field", choice($.identifier, $.code_splice_identifier))),

    tuple_literal: ($) => seq(".(", commaSep($._expression), ")"),

    struct_literal: ($) => seq(".{", commaSep($.struct_literal_field), "}"),

    struct_literal_field: ($) =>
      choice(
        alias($._inline_loop, $.inline_statement),
        seq(
          ".",
          field("name", choice($.identifier, $.code_splice_identifier)),
          "=",
          field("value", $._expression),
        ),
        field("value", $._expression),
      ),

    array_literal: ($) => seq(".[", commaSep($._expression), "]"),

    // `...` in a struct or slice pattern: the remaining fields or elements.
    pattern_rest: ($) => $._ellipsis,

    simd_literal: ($) => seq("#simd", field("value", $.array_literal)),

    matrix_literal: ($) =>
      seq(
        "#matrix",
        ".[",
        optional(seq(sep1($.matrix_row, ";"), optional(";"))),
        "]",
      ),

    matrix_row: ($) => commaSep1($._expression),

    // ------------------------------------------------------------------
    // Types

    _type: ($) => choice($.result_type, $._type_operand),

    // `E!T`: error first, right-associative, looser than every prefix.
    result_type: ($) =>
      prec.right(1, seq(
        field("error", $._type_operand),
        alias($._bang, "!"),
        field("type", $._type),
      )),

    _type_operand: ($) =>
      choice(
        $.function_type,
        $.tuple_type,
        $.parenthesized_type,
        $._non_paren_type,
      ),

    _non_paren_type: ($) =>
      choice(
        $.optional_type,
        $.pointer_type,
        $.array_type,
        $.many_pointer_type,
        $.layout_type,
        $.struct_declaration,
        $.union_declaration,
        $.enum_declaration,
        $.enum_flags_declaration,
        $.generic_type_variable,
        $.refined_type_variable,
        $.applied_projection_type,
        $.simd_type,
        $.generic_type,
        $.named_type,
        $.never_type,
        $.self_type,
        $.context_type,
        $.type_hole,
        // A value where a type is: an instance head `32 ::: instance
        // Checksum`, a header argument `Ring(s32, 8)` or `Gain(-0.5)`.
        $.integer_literal,
        $.float_literal,
        $.string_literal,
        alias($._negative_number, $.unary_expression),
      ),

    _negative_number: ($) =>
      seq(
        field("operator", alias($._negative_operator, $.prefix_operator)),
        field("argument", choice($.integer_literal, $.float_literal)),
      ),

    optional_type: ($) => seq(alias($._question, "?"), field("type", $._type_operand)),

    pointer_type: ($) =>
      seq(
        alias($._single_pointer_prefix, "*"),
        optional($._pointer_attributes),
        field("pointee", $._type_operand),
      ),

    // `*const #align 16 u8`: qualifiers and the alignment the pointer
    // promises. `#align` takes a literal, a name or a parenthesized
    // expression, so `*#align N *u8` stays a pointer to a pointer.
    // Qualifiers on either side of at most one `#align`.
    _pointer_attributes: ($) =>
      choice(
        seq(
          repeat1($._type_qualifier),
          optional(seq($.pointer_alignment, repeat($._type_qualifier))),
        ),
        seq($.pointer_alignment, repeat($._type_qualifier)),
      ),

    _type_qualifier: (_) => choice("const", "volatile"),

    pointer_alignment: ($) =>
      seq(
        "#align",
        field("alignment", choice($.integer_literal, $.identifier, $.parenthesized_expression)),
      ),

    // `[]T`, `[..]T`, `[N]T` with any constant expression for `N`, `[_]T`
    // counted from the initializer, and `[$N]T`.
    array_type: ($) =>
      choice(
        seq(
          "[",
          "]",
          optional($._pointer_attributes),
          field("element", $._type_operand),
        ),
        prec(PREC.postfix, seq(
          "[",
          field("length", choice(alias($.range_operator, ".."), $.type_hole)),
          "]",
          field("element", $._type_operand),
        )),
        seq(
          "[",
          field("length", $._expression),
          "]",
          field("element", $._type_operand),
        ),
      ),

    many_pointer_type: ($) =>
      seq(
        "[",
        alias($._single_pointer_prefix, "*"),
        "]",
        optional($._pointer_attributes),
        field("element", $._type_operand),
      ),

    // A bracket type where a value goes, `size_of([]u8)` or `Ints :: [..]s64;`.
    // Its element is read like a prefix operator's operand, so the expression
    // states never carry the type rules' lookaheads. (The compiler reads it as
    // a type, so `[2]s32.[...]` types the literal as `[2]s32`; here the
    // literal is the element's, `s32.[...]`.)
    _array_type_value: ($) =>
      prec(PREC.unary, choice(
        seq("[", "]", optional($._pointer_attributes), field("element", $._unary_operand)),
        seq(
          "[",
          field("length", choice(alias($.range_operator, ".."), $.type_hole)),
          "]",
          field("element", $._unary_operand),
        ),
        seq("[", field("length", $._expression), "]", field("element", $._unary_operand)),
      )),

    _many_pointer_type_value: ($) =>
      prec(PREC.unary, seq(
        "[",
        alias($._single_pointer_prefix, "*"),
        "]",
        optional($._pointer_attributes),
        field("element", $._unary_operand),
      )),

    layout_type: ($) =>
      seq(field("layout", choice("#aos", "#soa")), field("type", $._type_operand)),

    // `(x: s64) -> s64 #c_call`: a procedure type written in place takes one
    // calling convention after its result, `#c_call` or `#callconv(.Name)`,
    // as a `#fn_ptr` does. A directive after the result of a procedure, a
    // `#fn_ptr` or a procedure type is that one's, so a returned procedure
    // type takes its own in parentheses: `-> ((x: s64) -> s64 #c_call)`
    // (compiler: `parse_parenthesized_type`, bugs 208). The lower precedence
    // of the form with a directive leaves it to the outer signature wherever
    // both could take it.
    function_type: ($) =>
      choice(
        $._function_signature,
        prec(-1, seq($._function_signature, choice("#c_call", $.callconv_directive))),
      ),

    _function_signature: ($) =>
      seq(
        "(",
        commaSep(seq(optional("noalias"), $.type_element)),
        ")",
        $.arrow,
        field("return_type", $._type),
      ),

    tuple_type: ($) =>
      seq(
        "(",
        choice(
          seq(
            $.type_element,
            ",",
            repeat(seq($.type_element, ",")),
            optional($.type_element),
          ),
          seq(field("name", $.identifier), ":", field("type", $._type)),
        ),
        ")",
      ),

    parenthesized_type: ($) => seq("(", $._type, ")"),

    type_element: ($) =>
      seq(
        optional(seq(field("name", $.identifier), ":")),
        field("type", choice($.forall_type, $._type)),
      ),

    // `#forall(A, N: comptime_int) (x: A) -> A where Show(A)`: a polymorphic
    // procedure type, always a compile-time parameter. It stands only where a
    // parameter's type does (the checker takes it nowhere else): its `where`
    // condition would otherwise follow every type in the grammar.
    forall_type: ($) =>
      prec.right(seq(
        "#forall",
        "(",
        commaSep1($.forall_binder),
        ")",
        field("signature", $.function_type),
        optional(seq("where", field("condition", $._expression))),
      )),

    forall_binder: ($) =>
      seq(field("name", $.identifier), optional(seq(":", field("kind", $._type)))),

    // `$T` and a constructor binder applied to arguments, `$F(A, B)`.
    generic_type_variable: ($) =>
      prec.right(seq(
        "$",
        field("name", $.identifier),
        optional(seq("(", commaSep1(field("argument", $._type_argument)), ")")),
      )),

    // `$X/P`: a binder refined by a pattern on it or on its kind, applied to
    // arguments when the refinement takes none (`$F/((K) -> type)(X)`).
    // `$X/` is one token, so the `/` never competes with division.
    refined_type_variable: ($) =>
      prec.right(seq(
        field("binder", $.refined_binder),
        field("refinement", $._type_operand),
        optional(seq("(", commaSep1(field("argument", $._type_argument)), ")")),
      )),

    refined_binder: (_) => token(prec(1, /\$[A-Za-z_][A-Za-z0-9_]*\//)),

    // `Name`, `Module.Name`, `Name(T, 8)`, `Matrix(f64, 2, 3)`,
    // `Va_List(.Win64)`, and `Class(T).Item` after the arguments.
    // `Simd` is a keyword where a type goes; alone it is still a name.
    named_type: ($) => choice($.type_identifier, alias("Simd", $.identifier)),

    generic_type: ($) =>
      prec.right(PREC.postfix, seq(
        field("name", $.type_identifier),
        "(",
        commaSep(field("argument", $._type_argument)),
        ")",
        repeat(seq(".", field("member", choice($.identifier, $.code_splice_identifier)))),
      )),

    // `Class(args).F(more)`: an associated function applied in a type
    // (generic-constraints 6.4), as in `-> Pointer_Family(P).Pointer(T)`.
    applied_projection_type: ($) =>
      prec(1, seq(
        field("projection", $.generic_type),
        "(",
        commaSep(field("argument", $._type_argument)),
        ")",
      )),

    // `Table(#import "csv.glo")` takes a module as a value, and a value
    // parameter any constant expression: `Fixed(N + 1)`, `Files(.Read |
    // .Write)`. A name, a literal and a call read as a type.
    _type_argument: ($) =>
      choice(
        $._type,
        $.calling_convention,
        $.import_expression,
        seq($._expression_argument_ahead, $._expression),
      ),

    // `Simd(T, N)`: the lane count is any constant expression (`2 * 4`).
    simd_type: ($) =>
      prec(1, seq(
        field("name", alias("Simd", $.identifier)),
        "(",
        field("element", $._type),
        ",",
        field("lanes", $._expression),
        optional(","),
        ")",
      )),

    // Inlined into `named_type` and `generic_type`; its precedence is theirs
    // at the name, so `$M/Matrix(T, 2, 3)` gives the arguments to `Matrix`.
    type_identifier: ($) =>
      prec.right(PREC.postfix, choice(
        seq(
          choice($.identifier, $.code_splice_identifier),
          repeat(seq(".", choice($.identifier, $.code_splice_identifier))),
        ),
        // `(#import "kit.glo").Point`
        seq(
          alias($._module_in_parentheses, $.parenthesized_expression),
          repeat1(seq(".", $.identifier)),
        ),
      )),

    type_hole: (_) => "_",

    context_type: (_) => "#Context",

    self_type: (_) => "#Self_Type",

    never_type: (_) => "#Never",

    self_expression: (_) => "#self",

    // ------------------------------------------------------------------
    // Tokens

    char_literal: (_) =>
      token(seq("#char", /[ \t]*/, '"', repeat(choice(/[^"\\\n]/, /\\./)), '"')),

    boolean_literal: (_) => choice("true", "false"),

    null_literal: (_) => "null",

    label_none_literal: (_) => token(prec(2, "#undefined")),

    context_expression: (_) => "context",

    source_location_expression: (_) => "#source_location",

    identifier: (_) => /[\p{L}_][\p{L}\p{N}_]*/,

    code_splice_identifier: (_) => token(seq("``", /[\p{L}_][\p{L}\p{N}_]*/)),

    non_hygienic_identifier: (_) => token(seq("`", /[\p{L}_][\p{L}\p{N}_]*/)),

    label: (_) => token(seq("'", /[\p{L}_][\p{L}\p{N}_]*/)),

    quoted_operator: (_) =>
      token(
        choice(
          seq("'", /[\p{L}_][\p{L}\p{N}_]*/, "'"),
          seq(
            "'",
            choice(
              /[^:\p{L}_'\n\s;][^'\n\s;]*/,
              /:/,
              /::/,
              /:[^:'\n\s;][^'\n\s;]*/,
              /::[^:'\n\s;][^'\n\s;]*/,
              /:::[^'\n\s;][^'\n\s;]*/,
            ),
            "'",
          ),
        ),
      ),

    _negative_operator: (_) => token(prec(1, choice("-", "-%"))),

    // An operator that is both a prefix and an infix is one token, so that the
    // parser, not the lexer, decides which it is where both could stand
    // (after `return`, whose value is optional, or `if c`, whose body follows).
    _plus: (_) => token(prec(1, "+")),
    _tilde: (_) => token(prec(1, "~")),
    _double_bang: (_) => token(prec(1, "!!")),
    _ampersand: (_) => token(prec(1, "&")),
    _double_star: (_) => token(prec(1, /\*\*+/)),

    // `&x` and `&&x` share the tokens of `&` and `&&`; longer runs and the
    // many-pointer address `&!x` (repeated, `&!&!x`) are prefixes only.
    _reference_prefix: (_) => token(prec(1, /&&&+|(&!)+/)),

    // The infix-only standard operators, by level.
    _caret: (_) => token(prec(1, "^")),
    _shift_operator: (_) => token(prec(1, choice("<<", "<<|", ">>"))),
    _additive_operator: (_) => token(prec(1, choice("+%", "+|", "-|"))),
    _multiplicative_operator: (_) => token(prec(1, choice("/", "%", "*%", "*|"))),

    // The compiler lexes a whole run of operator characters as one token, so
    // declared operators such as `==>` or `<.>` may contain '=' or an inner
    // '.'; `,` and `?` never continue one, and none ends with '.'.
    operator: (_) =>
      token(
        prec(
          1,
          choice(
            /[+*\/<>!@%\^&|~](?:\.*[+\-*\/<>!@%\^&|~=])*/,
            /-(?:[+\-*\/<!@%\^&|~=](?:\.*[+\-*\/<>!@%\^&|~=])*)?/,
            /=(?:\.*[+\-*\/<>!@%\^&|~=])+/,
          ),
        ),
      ),

    // The tiers of the standard operators are tokens of their own. They share
    // the generic operator token's precedence, so a longer operator (`<<`,
    // `===`) still lexes whole and an exact spelling prefers the string.
    _equality_operator: (_) => token(prec(1, "==")),

    _ordering_operator: ($) =>
      choice($._less, $._less_equal, $._greater, $._greater_equal, $._three_way),

    _not_equal: (_) => token(prec(1, "!=")),
    _less: (_) => token(prec(1, "<")),
    _less_equal: (_) => token(prec(1, "<=")),
    _greater: (_) => token(prec(1, ">")),
    _greater_equal: (_) => token(prec(1, ">=")),
    _three_way: (_) => token(prec(1, "<=>")),

    _and_operator: (_) => token(prec(1, "&&")),

    // Also the empty parameter list of a lambda, `|| x`.
    _or_operator: (_) => token(prec(1, "||")),

    // Bitwise or, a pattern alternative, and a lambda's parameter bars.
    _pipe: (_) => token(prec(1, "|")),

    // `!` is a prefix, the infix result type in a value (`E![]u8`) and in a
    // type (`E!T`), and the mark of a negative instance; `?` is a prefix and
    // an optional type. One token each keeps the lexer from choosing.
    _bang: (_) => token(prec(1, "!")),

    _question: (_) => token(prec(1, "?")),

    // Dereferences, pointer types and multiplication share the one-star token.
    _single_pointer_prefix: (_) => token(prec(1, "*")),

    _pointer_prefix: ($) => choice($._single_pointer_prefix, $._double_star),

    suffix_operator: (_) => token(prec(1, "++")),

    range_operator: (_) => token(prec(2, choice("..=", ".."))),

    // The try operator is attached to its operand: `x? y`, `x?.y`. A `?`
    // with a space before it and none after starts the next operand instead,
    // as the present value `?y` (`ifx c ?a else null`).
    try_operator: (_) => token.immediate(prec(2, "?")),

    _ellipsis: (_) => token(prec(3, "...")),

    _tuple_index: (_) => token(/[0-9][0-9_]*/),

    assignment_operator: (_) =>
      token(
        prec(
          3,
          choice(
            "+=",
            "-=",
            "*=",
            "/=",
            "%=",
            "<<=",
            "<<|=",
            ">>=",
            ">>|=",
            "&=",
            "|=",
            "^=",
            /[+*\/@%\^&|~][+\-*\/<>!@%\^&|~]*=/,
            /-[+\-*\/<!@%\^&|~][+\-*\/<>!@%\^&|~]*=/,
          ),
        ),
      ),

    arrow: (_) => token(prec(2, "->")),

    integer_literal: (_) =>
      token(choice(
        /[0-9][0-9_]*#[0-9A-Za-z][0-9A-Za-z_]*/,
        /[0-9][0-9_]*/,
      )),

    float_literal: (_) =>
      token(choice(
        /[0-9][0-9_]*\.[0-9][0-9_]*(?:[eE][+-]?[0-9][0-9_]*)?/,
        /[0-9][0-9_]*[eE][+-]?[0-9][0-9_]*/,
      )),

    string_literal: (_) => quotedString('"'),

    c_string_literal: (_) => quotedString('c"'),

    byte_string_literal: (_) => quotedString('b"'),

    multiline_string_line: (_) => token(seq("\\\\", /[^\n]*/)),
  },
});

// The standard operators tighter than `|`, with their levels.
function tightOperators($) {
  return [
    [PREC.bit_xor, alias($._caret, $.operator)],
    [PREC.bit_and, alias($._ampersand, $.operator)],
    [PREC.shift, alias($._shift_operator, $.operator)],
    [PREC.additive, choice(
      alias($._plus, $.operator),
      alias($._negative_operator, $.operator),
      alias($._additive_operator, $.operator),
    )],
    [PREC.multiplicative, choice(
      alias($._single_pointer_prefix, $.operator),
      alias($._multiplicative_operator, $.operator),
    )],
    [PREC.operator, $._binary_operator],
  ];
}

function binary($, precedence, operator) {
  return prec.left(precedence, seq(
    field("left", $._expression),
    field("operator", typeof operator === "string" ? alias(operator, $.operator) : operator),
    field("right", $._expression),
  ));
}

function quotedString(start) {
  return token(seq(start, repeat(choice(/[^"\\]/, /\\[\s\S]/)), '"'));
}

// A procedure's result, directives, `where` clauses and body. A body is
// required unless a directive (`#foreign`, `#magic`) supplies it; a class
// method may be a bare signature.
function functionTail($, allowSignature = false) {
  const bodyless = seq($._bodyless_modifier, repeat(choice($._function_modifier, $._bodyless_modifier)));
  return seq(
    optional(seq($.arrow, field("return_type", $._type))),
    repeat($._function_modifier),
    choice(
      seq(repeat($.where_clause), field("body", $.block)),
      seq(
        allowSignature ? optional(bodyless) : bodyless,
        repeat($.where_clause),
        ";",
      ),
    ),
  );
}

function commaSep(rule) {
  return optional(commaSep1(rule));
}

function commaSep1(rule) {
  return seq(rule, repeat(seq(",", rule)), optional(","));
}

function sep1(rule, separator) {
  return seq(rule, repeat(seq(separator, rule)));
}
