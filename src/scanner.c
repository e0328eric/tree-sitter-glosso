#include "tree_sitter/parser.h"

enum TokenType {
  SYMBOLIC_SUFFIX_OPERATOR,
  COMMENT,
  SWITCH_ELSE,
  JUMP_COLON,
  LABEL_COLON,
  IMPORT_AHEAD,
  IFX_VALUE_AHEAD,
  EXPRESSION_ARGUMENT_AHEAD,
};

static bool is_space(int32_t c) {
  return c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '\v' || c == '\f';
}

static bool is_word_char(int32_t c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
         c == '_' || c >= 0x80;
}

static bool is_operator(int32_t c) {
  switch (c) {
    case '+': case '-': case '*': case '/': case '<': case '>': case '!':
    case '@': case '%': case '^': case '&': case '|': case '~': case '=':
      return true;
    default:
      return false;
  }
}

// Consumes the rest of a comment whose opening '/' has been consumed and whose
// second character ('/' or '*') is the lookahead. Block comments nest as in the
// compiler's lexer: every "/*" needs its own "*/". Returns false for an
// unterminated block comment, which the compiler rejects.
static bool finish_comment(TSLexer *lexer) {
  if (lexer->lookahead == '/') {
    while (!lexer->eof(lexer) && lexer->lookahead != '\n') lexer->advance(lexer, false);
    return true;
  }
  lexer->advance(lexer, false);
  unsigned depth = 1;
  while (depth > 0) {
    if (lexer->eof(lexer)) return false;
    int32_t c = lexer->lookahead;
    lexer->advance(lexer, false);
    if (c == '/' && lexer->lookahead == '*') {
      lexer->advance(lexer, false);
      depth++;
    } else if (c == '*' && lexer->lookahead == '/') {
      lexer->advance(lexer, false);
      depth--;
    }
  }
  return true;
}

// Skips whitespace and comments, nested ones included. Returns false when a
// '/' starts something other than a comment or a block comment never closes.
static bool skip_trivia(TSLexer *lexer) {
  for (;;) {
    while (is_space(lexer->lookahead)) lexer->advance(lexer, false);
    if (lexer->lookahead != '/') return true;
    lexer->advance(lexer, false);
    if (lexer->lookahead != '/' && lexer->lookahead != '*') return false;
    if (!finish_comment(lexer)) return false;
  }
}

void *tree_sitter_glosso_external_scanner_create(void) { return NULL; }
void tree_sitter_glosso_external_scanner_destroy(void *payload) { (void)payload; }

unsigned tree_sitter_glosso_external_scanner_serialize(void *payload, char *buffer) {
  (void)payload;
  (void)buffer;
  return 0;
}

void tree_sitter_glosso_external_scanner_deserialize(void *payload, const char *buffer, unsigned length) {
  (void)payload;
  (void)buffer;
  (void)length;
}

// `else;` is a switch's default arm. Where an arm may end, an `else` that a
// `;` follows (past any trivia) is returned as its own token, so a pending
// `if` statement ends before it instead of taking it as its `else`.
static bool scan_switch_else(TSLexer *lexer) {
  static const char word[] = "else";
  for (const char *c = word; *c; c++) {
    if (lexer->lookahead != *c) return false;
    lexer->advance(lexer, false);
  }
  if (is_word_char(lexer->lookahead)) return false;
  lexer->mark_end(lexer);
  if (!skip_trivia(lexer) || lexer->lookahead != ';') return false;
  lexer->result_symbol = SWITCH_ELSE;
  return true;
}

// Reads `word` and returns whether it ends there, as a keyword does.
static bool scan_word(TSLexer *lexer, const char *word) {
  for (const char *c = word; *c; c++) {
    if (lexer->lookahead != *c) return false;
    lexer->advance(lexer, false);
  }
  return !is_word_char(lexer->lookahead);
}

// Whether a block or a loop that a label names begins here: `{`, `while`,
// `for`, or `#inline` before `while` or `for` (the compiler's
// `labeled_construct_ahead`).
static bool labeled_construct_ahead(TSLexer *lexer) {
  switch (lexer->lookahead) {
    case '{':
      return true;
    case 'w':
      return scan_word(lexer, "while");
    case 'f':
      return scan_word(lexer, "for");
    case '#':
      lexer->advance(lexer, false);
      if (!scan_word(lexer, "inline") || !skip_trivia(lexer)) return false;
      return lexer->lookahead == 'w' ? scan_word(lexer, "while") : scan_word(lexer, "for");
    default:
      return false;
  }
}

// The `:` of `break :'outer` and `continue :'outer`, which a label follows,
// and the `:` of a label definition, `'outer:`, which a block or a loop
// follows. Any other `:` is left to the grammar's lexer, and so are `::`
// and `:=`.
static bool scan_colon(TSLexer *lexer, const bool *valid_symbols) {
  lexer->advance(lexer, false);
  if (lexer->lookahead == ':' || lexer->lookahead == '=') return false;
  lexer->mark_end(lexer);
  if (!skip_trivia(lexer)) return false;
  if (valid_symbols[JUMP_COLON] && lexer->lookahead == '\'') {
    lexer->result_symbol = JUMP_COLON;
    return true;
  }
  if (valid_symbols[LABEL_COLON] && labeled_construct_ahead(lexer)) {
    lexer->result_symbol = LABEL_COLON;
    return true;
  }
  return false;
}

// Skips a string whose opening quote is the lookahead.
static bool skip_string(TSLexer *lexer) {
  lexer->advance(lexer, false);
  while (lexer->lookahead != '"') {
    if (lexer->lookahead == '\\') lexer->advance(lexer, false);
    if (lexer->eof(lexer) || lexer->lookahead == '\n') return false;
    lexer->advance(lexer, false);
  }
  lexer->advance(lexer, false);
  return true;
}

// Skips the module arguments whose `(` is the lookahead.
static bool skip_arguments(TSLexer *lexer) {
  unsigned depth = 0;
  do {
    if (!skip_trivia(lexer) || lexer->eof(lexer)) return false;
    int32_t c = lexer->lookahead;
    if (c == '"') {
      if (!skip_string(lexer)) return false;
      continue;
    }
    lexer->advance(lexer, false);
    if (c == '(') depth++;
    if (c == ')') depth--;
  } while (depth > 0);
  return true;
}

// Whether ` (#import "M"(args)).` follows the condition of an `ifx`, an `if` or
// a loop: the value or the body, not the arguments of the condition's last
// operand (the compiler's `imported_value_ahead`). Before an `else` the module
// itself is the value. The token takes no text.
static bool scan_import_ahead(TSLexer *lexer) {
  lexer->mark_end(lexer);
  lexer->advance(lexer, false);
  if (!skip_trivia(lexer) || lexer->lookahead != '#' || !scan_word(lexer, "#import")) return false;
  if (!skip_trivia(lexer) || lexer->lookahead != '"' || !skip_string(lexer)) return false;
  if (!skip_trivia(lexer)) return false;
  if (lexer->lookahead == '(' && (!skip_arguments(lexer) || !skip_trivia(lexer))) return false;
  if (lexer->lookahead != ')') return false;
  lexer->advance(lexer, false);
  if (!skip_trivia(lexer) || (lexer->lookahead != '.' && !scan_word(lexer, "else"))) return false;
  lexer->result_symbol = IMPORT_AHEAD;
  return true;
}

// The tokens that the two scans below tell apart. They read ahead only, to
// decide on a token without text, so each keeps no more than its kind and the
// start of its spelling.
typedef enum {
  T_END,           // the end of the file, or a token no expression has
  T_CLOSE,         // `)`, `]`, `}`
  T_COMMA,
  T_SEMICOLON,
  T_COLON,
  T_PAREN,         // `(`
  T_BRACKET,       // `[`
  T_BRACE,         // `{`
  T_LITERAL,       // `.{`, `.[`, `.(`: its bracket is consumed
  T_MEMBER,        // `.name`, `.``name`, `.'+'`, `.0`
  T_DOT_OPERATOR,  // `.*`, `.&`, `.&!`
  T_RANGE,         // `..`, `..=`, `...`
  T_WORD,
  T_SPLICE,        // ``name
  T_NUMBER,
  T_STRING,
  T_PREFIXED_STRING,  // `c"..."`, `b"..."`
  T_QUOTED,        // `'+'`, `'name`
  T_BACKTICK,      // `name
  T_DOLLAR,
  T_DIRECTIVE,     // `text` has its name without the `#`
  T_QUESTION,
  T_OPERATOR,
} TokenKind;

typedef struct {
  TokenKind kind;
  bool spaced;     // a space or a comment stands before it
  unsigned length;
  char text[12];   // cut where it is longer
} Token;

static void take(TSLexer *lexer, Token *token) {
  if (token->length + 1 < sizeof token->text) {
    token->text[token->length] = lexer->lookahead < 0x80 ? (char)lexer->lookahead : '_';
    token->text[token->length + 1] = '\0';
  }
  token->length++;
  lexer->advance(lexer, false);
}

static void take_word(TSLexer *lexer, Token *token) {
  while (is_word_char(lexer->lookahead)) take(lexer, token);
}

static bool is_text(const Token *token, const char *text) {
  const char *c = token->text;
  while (*c && *c == *text) c++, text++;
  return *c == *text;
}

static Token next_token(TSLexer *lexer) {
  Token token = {.kind = T_END, .spaced = false, .length = 0, .text = ""};
  for (;;) {
    while (is_space(lexer->lookahead)) {
      token.spaced = true;
      lexer->advance(lexer, false);
    }
    if (lexer->lookahead != '/') break;
    take(lexer, &token);
    if (lexer->lookahead != '/' && lexer->lookahead != '*') {
      token.kind = T_OPERATOR;
      while (is_operator(lexer->lookahead)) take(lexer, &token);
      return token;
    }
    if (!finish_comment(lexer)) return token;
    token.spaced = true;
    token.length = 0;
    token.text[0] = '\0';
  }
  if (lexer->eof(lexer)) return token;

  int32_t c = lexer->lookahead;
  if (c >= '0' && c <= '9') {
    token.kind = T_NUMBER;
    while (is_word_char(lexer->lookahead) || lexer->lookahead == '#') take(lexer, &token);
    return token;
  }
  if (is_word_char(c)) {
    token.kind = T_WORD;
    take_word(lexer, &token);
    if (lexer->lookahead == '"' && token.length == 1 && (c == 'c' || c == 'b')) {
      token.kind = skip_string(lexer) ? T_PREFIXED_STRING : T_END;
    }
    return token;
  }
  if (is_operator(c)) {
    token.kind = T_OPERATOR;
    while (is_operator(lexer->lookahead)) take(lexer, &token);
    return token;
  }
  if (c == '"') {
    token.kind = skip_string(lexer) ? T_STRING : T_END;
    return token;
  }
  take(lexer, &token);
  switch (c) {
    case ')': case ']': case '}': token.kind = T_CLOSE; break;
    case ',': token.kind = T_COMMA; break;
    case ';': token.kind = T_SEMICOLON; break;
    case ':': token.kind = T_COLON; break;
    case '(': token.kind = T_PAREN; break;
    case '[': token.kind = T_BRACKET; break;
    case '{': token.kind = T_BRACE; break;
    case '$': token.kind = T_DOLLAR; break;
    case '?': token.kind = T_QUESTION; break;
    case '#':
      token.kind = T_DIRECTIVE;
      token.length = 0;
      token.text[0] = '\0';
      take_word(lexer, &token);
      break;
    case '`':
      token.kind = T_BACKTICK;
      if (lexer->lookahead == '`') {
        token.kind = T_SPLICE;
        lexer->advance(lexer, false);
      }
      take_word(lexer, &token);
      break;
    case '\'':
      token.kind = T_QUOTED;
      while (!lexer->eof(lexer) && !is_space(lexer->lookahead) && lexer->lookahead != ';') {
        bool closes = lexer->lookahead == '\'';
        lexer->advance(lexer, false);
        if (closes) break;
      }
      break;
    case '.':
      c = lexer->lookahead;
      if (c == '{' || c == '[' || c == '(') {
        token.kind = T_LITERAL;
        lexer->advance(lexer, false);
      } else if (c == '.') {
        token.kind = T_RANGE;
        while (lexer->lookahead == '.' || lexer->lookahead == '=') lexer->advance(lexer, false);
      } else if (c == '*' || c == '&') {
        token.kind = T_DOT_OPERATOR;
        lexer->advance(lexer, false);
        if (c == '&' && lexer->lookahead == '!') lexer->advance(lexer, false);
      } else {
        token.kind = T_MEMBER;
        while (lexer->lookahead == '`') lexer->advance(lexer, false);
        if (lexer->lookahead == '\'') {
          do lexer->advance(lexer, false);
          while (!lexer->eof(lexer) && !is_space(lexer->lookahead) && lexer->lookahead != '\'');
          lexer->advance(lexer, false);
        }
        take_word(lexer, &token);
      }
      break;
    default: break;
  }
  return token;
}

// Skips to the end of the bracket whose opening is consumed. `*named` says
// whether an argument in it is named or spread, as only a call's may be:
// `add(.b = 2)`, `add(pair...)`.
static bool skip_group(TSLexer *lexer, bool *named) {
  unsigned depth = 1;
  while (depth > 0) {
    Token token = next_token(lexer);
    switch (token.kind) {
      case T_END: return false;
      case T_PAREN: case T_BRACKET: case T_BRACE: case T_LITERAL: depth++; break;
      case T_CLOSE: depth--; break;
      case T_RANGE: case T_OPERATOR:
        if (named && depth == 1 && (token.kind == T_RANGE || is_text(&token, "="))) *named = true;
        break;
      default: break;
    }
  }
  return true;
}

// Whether the `.name` ahead, which a space sets apart from the condition of an
// `ifx`, is its first value: `ifx night .Grass else .Snow`. The compiler reads
// a member access where a value follows it (`ifx list .is_empty() 0 else 1`),
// and only where the condition would otherwise run into the `else` ends it
// before the last such name (`parse_ifx_condition`). The name is consumed.
static bool spaced_name_is_value(TSLexer *lexer) {
  bool after_operand = true;
  for (;;) {
    Token token = next_token(lexer);
    switch (token.kind) {
      case T_MEMBER:
        if (token.length == 0) return false;
        // The last of them is the value.
        if (after_operand && token.spaced) return false;
        after_operand = true;
        break;
      case T_PAREN: case T_BRACKET:
        if (!skip_group(lexer, NULL)) return false;
        after_operand = true;
        break;
      case T_LITERAL:
        if (after_operand || !skip_group(lexer, NULL)) return false;
        after_operand = true;
        break;
      case T_WORD:
        if (is_text(&token, "else")) return after_operand;
        if (after_operand || is_text(&token, "ifx")) return false;
        if (is_text(&token, "cast")) {
          do token = next_token(lexer);
          while (token.kind == T_COMMA || token.kind == T_WORD);
          if (token.kind != T_PAREN || !skip_group(lexer, NULL)) return false;
        } else {
          after_operand = !is_text(&token, "acast");
        }
        break;
      case T_NUMBER: case T_STRING: case T_PREFIXED_STRING: case T_SPLICE: case T_BACKTICK:
        if (after_operand) return false;
        after_operand = true;
        break;
      case T_DIRECTIVE:
        if (after_operand) return false;
        if (is_text(&token, "char") && next_token(lexer).kind != T_STRING) return false;
        after_operand = true;
        break;
      case T_QUESTION:
        // `x?` tries `x`; ` ?x` starts a value, as the compiler reads it.
        if (after_operand && token.spaced && !is_space(lexer->lookahead)) return false;
        break;
      case T_DOT_OPERATOR: break;
      case T_OPERATOR: case T_QUOTED: case T_RANGE: after_operand = false; break;
      default: return false;
    }
  }
}

typedef enum { READS_AS_TYPE, READS_AS_IMPORT, READS_AS_EXPRESSION } Reading;

// How the argument of a type ahead is read, up to the `,` or `)` behind it,
// whose kind `*end` gets. The compiler reads a type, and an expression when no
// type reaches the end (`parse_type_or_value_argument`): a name, a literal and
// a call read as a type, `N + 1`, `!true`, `.Read | .Write` and `(N)` in
// `(N).x` as an expression. A length in brackets and the arguments of a
// type in the argument are read on their own.
static Reading read_argument(TSLexer *lexer, TokenKind *end, unsigned depth) {
  bool after_operand = false;
  bool after_group = false;
  bool after_variant = false;
  Reading reading = READS_AS_TYPE;
  *end = T_END;
  if (depth > 32) return READS_AS_TYPE;
  for (;;) {
    Token token = next_token(lexer);
    bool behind_group = after_group;
    bool behind_variant = after_variant;
    after_group = after_variant = false;
    switch (token.kind) {
      case T_END: case T_CLOSE: case T_COMMA: case T_SEMICOLON:
        *end = token.kind;
        return reading;
      case T_COLON:
        after_operand = false;
        break;
      case T_WORD:
        if (is_text(&token, "ifx") || is_text(&token, "if") || is_text(&token, "case") ||
            is_text(&token, "cast") || is_text(&token, "acast") || is_text(&token, "context") ||
            is_text(&token, "for") || is_text(&token, "while")) {
          return READS_AS_EXPRESSION;
        }
        after_operand = !is_text(&token, "const") && !is_text(&token, "volatile") &&
                        !is_text(&token, "noalias");
        break;
      case T_SPLICE: case T_NUMBER: case T_STRING:
        after_operand = true;
        break;
      case T_DOLLAR:
        // `$T`, `$F(A)`, `$X/P`
        if (next_token(lexer).kind != T_WORD) return READS_AS_TYPE;
        after_operand = lexer->lookahead != '/';
        if (!after_operand) lexer->advance(lexer, false);
        break;
      case T_MEMBER:
        // `(PAIR).b`; `(#import "kit.glo").Point` names a type.
        if (behind_group && reading != READS_AS_IMPORT) return READS_AS_EXPRESSION;
        if (token.length == 0 || (token.text[0] >= '0' && token.text[0] <= '9')) return READS_AS_EXPRESSION;
        after_variant = !after_operand;
        after_operand = true;
        break;
      case T_PAREN:
        // `.Line(3)` is a value of the parameter's union; `.Win64` alone also
        // reads as a type.
        if (behind_variant) return READS_AS_EXPRESSION;
        if (after_operand) {
          bool named = false;
          if (!skip_group(lexer, &named)) return READS_AS_TYPE;
          if (named) return READS_AS_EXPRESSION;
          break;
        }
        for (TokenKind stop = T_COMMA; stop != T_CLOSE;) {
          Reading element = read_argument(lexer, &stop, depth + 1);
          if (element == READS_AS_EXPRESSION) return element;
          if (element == READS_AS_IMPORT) reading = element;
          if (stop != T_CLOSE && stop != T_COMMA) return READS_AS_TYPE;
        }
        after_operand = after_group = true;
        break;
      case T_BRACKET:
        if (after_operand) return READS_AS_EXPRESSION;
        if (!skip_group(lexer, NULL)) return READS_AS_TYPE;
        break;
      case T_QUESTION:
        if (after_operand) return READS_AS_EXPRESSION;
        break;
      case T_OPERATOR: {
        if (is_text(&token, "->")) {
          after_operand = false;
          break;
        }
        if (is_text(&token, "!")) {
          if (!after_operand) return READS_AS_EXPRESSION;
          after_operand = false;
          break;
        }
        if (is_text(&token, "-") && !after_operand) {
          if (next_token(lexer).kind != T_NUMBER) return READS_AS_EXPRESSION;
          after_operand = true;
          break;
        }
        const char *c = token.text;
        while (*c == '*') c++;
        if (*c || after_operand) return READS_AS_EXPRESSION;
        break;
      }
      case T_DIRECTIVE:
        if (is_text(&token, "Never") || is_text(&token, "Self_Type") || is_text(&token, "Context")) {
          after_operand = true;
        } else if (is_text(&token, "import")) {
          if (next_token(lexer).kind != T_STRING) return READS_AS_TYPE;
          reading = READS_AS_IMPORT;
          after_operand = true;
        } else if (is_text(&token, "align") || is_text(&token, "callconv")) {
          bool convention = token.text[0] == 'c';
          if (next_token(lexer).kind == T_PAREN && !skip_group(lexer, NULL)) return READS_AS_TYPE;
          after_operand = convention;
        } else if (!is_text(&token, "aos") && !is_text(&token, "soa") && !is_text(&token, "c_call")) {
          return READS_AS_EXPRESSION;
        }
        break;
      case T_RANGE:
        return READS_AS_TYPE;
      default:
        return READS_AS_EXPRESSION;
    }
  }
}

bool tree_sitter_glosso_external_scanner_scan(void *payload, TSLexer *lexer, const bool *valid_symbols) {
  (void)payload;
  if (!valid_symbols[COMMENT] && !valid_symbols[SYMBOLIC_SUFFIX_OPERATOR] && !valid_symbols[SWITCH_ELSE] &&
      !valid_symbols[JUMP_COLON] && !valid_symbols[LABEL_COLON] && !valid_symbols[IMPORT_AHEAD] &&
      !valid_symbols[IFX_VALUE_AHEAD] && !valid_symbols[EXPRESSION_ARGUMENT_AHEAD]) {
    return false;
  }
  // While the parser recovers from an error every token is valid, and one
  // without text would not move it on.
  bool recovering = valid_symbols[IFX_VALUE_AHEAD] && valid_symbols[EXPRESSION_ARGUMENT_AHEAD];
  bool spaced = is_space(lexer->lookahead);
  while (is_space(lexer->lookahead)) lexer->advance(lexer, true);

  if (spaced && valid_symbols[IMPORT_AHEAD] && lexer->lookahead == '(') return scan_import_ahead(lexer);

  if (valid_symbols[IFX_VALUE_AHEAD] && !recovering && lexer->lookahead == '.') {
    lexer->mark_end(lexer);
    lexer->result_symbol = IFX_VALUE_AHEAD;
    lexer->advance(lexer, false);
    if (lexer->lookahead == '{' || lexer->lookahead == '[') return true;
    if (!spaced || !is_word_char(lexer->lookahead) || (lexer->lookahead >= '0' && lexer->lookahead <= '9')) {
      return false;
    }
    while (is_word_char(lexer->lookahead)) lexer->advance(lexer, false);
    return spaced_name_is_value(lexer);
  }

  if (valid_symbols[EXPRESSION_ARGUMENT_AHEAD] && !recovering && lexer->lookahead != '/') {
    lexer->mark_end(lexer);
    TokenKind end;
    lexer->result_symbol = EXPRESSION_ARGUMENT_AHEAD;
    return read_argument(lexer, &end, 0) == READS_AS_EXPRESSION;
  }

  if (valid_symbols[SWITCH_ELSE] && lexer->lookahead == 'e') return scan_switch_else(lexer);
  if (lexer->lookahead == ':') {
    return (valid_symbols[JUMP_COLON] || valid_symbols[LABEL_COLON]) && scan_colon(lexer, valid_symbols);
  }

  int32_t first = lexer->lookahead;
  if (!is_operator(first)) return false;
  lexer->advance(lexer, false);
  int32_t second = lexer->lookahead;

  // Comments are extras, so they are valid wherever a token may start.
  if (first == '/' && (second == '/' || second == '*')) {
    if (!valid_symbols[COMMENT] || !finish_comment(lexer)) return false;
    lexer->mark_end(lexer);
    lexer->result_symbol = COMMENT;
    return true;
  }
  if (!valid_symbols[SYMBOLIC_SUFFIX_OPERATOR]) return false;

  unsigned length = 1;
  while (is_operator(lexer->lookahead)) {
    lexer->advance(lexer, false);
    length++;
  }
  if (length == 1 && (first == '=' || first == '@')) return false;
  if (length == 2 && first == '-' && second == '>') return false;

  // Only the operator belongs to the token. Look past comments and whitespace
  // to distinguish a suffix from a binary operator with a following operand.
  lexer->mark_end(lexer);
  if (!skip_trivia(lexer)) return false;
  switch (lexer->lookahead) {
    case ',': case ';': case ')': case ']': case '}':
      lexer->result_symbol = SYMBOLIC_SUFFIX_OPERATOR;
      return true;
    default:
      return false;
  }
}
