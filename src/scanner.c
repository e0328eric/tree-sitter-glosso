#include "tree_sitter/parser.h"

enum TokenType {
  SYMBOLIC_SUFFIX_OPERATOR,
  COMMENT,
  SWITCH_ELSE,
  JUMP_COLON,
  LABEL_COLON,
  IMPORT_AHEAD,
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

bool tree_sitter_glosso_external_scanner_scan(void *payload, TSLexer *lexer, const bool *valid_symbols) {
  (void)payload;
  if (!valid_symbols[COMMENT] && !valid_symbols[SYMBOLIC_SUFFIX_OPERATOR] && !valid_symbols[SWITCH_ELSE] &&
      !valid_symbols[JUMP_COLON] && !valid_symbols[LABEL_COLON] && !valid_symbols[IMPORT_AHEAD]) {
    return false;
  }
  bool spaced = is_space(lexer->lookahead);
  while (is_space(lexer->lookahead)) lexer->advance(lexer, true);

  if (spaced && valid_symbols[IMPORT_AHEAD] && lexer->lookahead == '(') return scan_import_ahead(lexer);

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
