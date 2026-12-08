"use strict";

// Dependencies
var Fs = require("fs");

/*
 * A COBOL interpreter written in JavaScript, so COBOL code can run without
 * the `cobc` compiler. It supports a subset of the language:
 *
 *  - Fixed and free source format, `*` comment lines and `*>` comments.
 *  - WORKING-STORAGE / LOCAL-STORAGE items: groups, FILLER, `PIC X/A/9/S/V/Z`
 *    (with `.` and `,` insertion), `VALUE` and level 88 conditions.
 *  - ACCEPT, ADD, CALL (only the sleep routines, which are ignored), COMPUTE,
 *    CONTINUE, DISPLAY, DIVIDE, EVALUATE, EXIT, GO TO, GOBACK, IF,
 *    INITIALIZE, MOVE, MULTIPLY, PERFORM, SET, STOP RUN and SUBTRACT.
 *
 * Anything else (files, tables, intrinsic functions, ...) is reported as a
 * syntax error naming the unsupported feature.
 */

// Words that start a statement
var VERBS = [
    "ACCEPT", "ADD", "CALL", "COMPUTE", "CONTINUE", "DISPLAY", "DIVIDE",
    "EVALUATE", "EXIT", "GO", "GOBACK", "IF", "INITIALIZE", "MOVE",
    "MULTIPLY", "PERFORM", "SET", "STOP", "SUBTRACT"
];

var FIGURATIVES = {
    "ZERO": "0", "ZEROS": "0", "ZEROES": "0",
    "SPACE": " ", "SPACES": " ",
    "HIGH-VALUE": "\xff", "HIGH-VALUES": "\xff",
    "LOW-VALUE": "\x00", "LOW-VALUES": "\x00",
    "QUOTE": "\"", "QUOTES": "\""
};

var USAGES = [
    "DISPLAY", "BINARY", "PACKED-DECIMAL", "COMP", "COMP-3", "COMP-4",
    "COMP-5", "COMPUTATIONAL", "COMPUTATIONAL-3", "COMPUTATIONAL-4",
    "COMPUTATIONAL-5"
];

var DATA_CLAUSES = ["PIC", "PICTURE", "VALUE", "VALUES", "USAGE"].concat(USAGES);

// Subprograms which only pause the program: the interpreter skips them
var SLEEP_CALLS = ["CBL_OC_NANOSLEEP", "CBL_GC_NANOSLEEP", "C$SLEEP"];

var ACCEPT_SOURCES = [
    "ARGUMENT-VALUE", "COMMAND-LINE", "DATE", "DAY", "DAY-OF-WEEK", "TIME",
    "CONSOLE", "SYSIN", "STDIN"
];

/**
 * Jump
 * A change of the normal control flow (`STOP RUN`, `GO TO`, `EXIT ...`).
 *
 * @name Jump
 * @function
 * @param {String} kind One of `stop`, `goto`, `paragraph`, `section`, `perform` or `cycle`.
 * @param {String} target The paragraph name, for `goto`.
 */
function Jump(kind, target) {
    this.kind = kind;
    this.target = target;
}

/**
 * SyntaxFailure
 * Creates the error thrown for invalid or unsupported source code.
 *
 * @name SyntaxFailure
 * @function
 * @param {String} message The error message.
 * @param {Number} line The source line.
 * @return {Error} The error.
 */
function SyntaxFailure(message, line) {
    var err = new Error((line ? "Line " + line + ": " : "") + message);
    err.name = "CobolSyntaxError";
    err.line = line;
    return err;
}

/**
 * Tokenize
 * Splits the COBOL source into tokens.
 *
 * @name Tokenize
 * @function
 * @param {String} source The COBOL source code.
 * @return {Array} The tokens (`word`, `str`, `num`, `op`, `pic` and `period`).
 */
function Tokenize(source) {
    var tokens = [];

    function isPicKeyword(token) {
        return token && token.type === "word" && (token.upper === "PIC" || token.upper === "PICTURE");
    }

    source.split(/\r?\n/).forEach(function (line, index) {
        var lineNo = index + 1,
            pos = 0,
            m = null,
            rest = "",
            last = null,
            prev = null;

        line = line.replace(/\t/g, "    ");

        // Fixed format: sequence area (columns 1-6) and indicator (column 7)
        if (/^[0-9 ]{6}/.test(line)) {
            var indicator = line.charAt(6);
            if (indicator === "*" || indicator === "/") {
                return;
            }
            if (indicator === "-") {
                throw SyntaxFailure("Continuation lines are not supported", lineNo);
            }
            line = line.slice(6);
        }

        while (pos < line.length) {
            rest = line.slice(pos);

            if ((m = /^[\s,;]+/.exec(rest))) {
                pos += m[0].length;
                continue;
            }

            if (rest.slice(0, 2) === "*>") {
                break;
            }

            // The PICTURE string is read as it is
            last = tokens[tokens.length - 1];
            prev = tokens[tokens.length - 2];
            if (isPicKeyword(last) || last && last.upper === "IS" && isPicKeyword(prev)) {
                m = /^\S+/.exec(rest);
                if (!/^IS$/i.test(m[0])) {
                    tokens.push({ type: "pic", value: m[0].replace(/\.$/, ""), line: lineNo });
                    if (/\.$/.test(m[0])) {
                        tokens.push({ type: "period", value: ".", line: lineNo });
                    }
                    pos += m[0].length;
                    continue;
                }
            }

            if (rest[0] === "\"" || rest[0] === "'") {
                var quote = rest[0];
                m = new RegExp("^" + quote + "((?:[^" + quote + "]|" + quote + quote + ")*)" + quote).exec(rest);
                if (!m) {
                    throw SyntaxFailure("Unterminated string literal", lineNo);
                }
                tokens.push({ type: "str", value: m[1].split(quote + quote).join(quote), line: lineNo });
            } else if ((m = /^(\d*\.\d+|\d+)(?![\w-])/.exec(rest))) {
                tokens.push({ type: "num", value: m[0], line: lineNo });
            } else if ((m = /^[A-Za-z0-9_][\w-]*/.exec(rest))) {
                tokens.push({ type: "word", value: m[0], upper: m[0].toUpperCase(), line: lineNo });
            } else if ((m = /^(\*\*|>=|<=|<>|[()+\-*\/=<>:&])/.exec(rest))) {
                tokens.push({ type: "op", value: m[0], line: lineNo });
            } else if ((m = /^\.(?=\s|$)/.exec(rest))) {
                tokens.push({ type: "period", value: ".", line: lineNo });
            } else {
                throw SyntaxFailure("Unexpected character \"" + rest[0] + "\"", lineNo);
            }

            pos += m[0].length;
        }
    });

    return tokens;
}

/**
 * ParsePicture
 * Parses a PICTURE string.
 *
 * @name ParsePicture
 * @function
 * @param {String} source The PICTURE string (e.g. `X(10)` or `S9(5)V99`).
 * @param {Number} line The source line.
 * @return {Object} The picture description.
 */
function ParsePicture(source, line) {
    var expanded = source.toUpperCase().replace(/(.)\((\d+)\)/g, function (all, c, n) {
        return c.repeat(Number(n));
    });

    if (/^[XA9]+$/.test(expanded) && /[XA]/.test(expanded)) {
        return { type: "alphanumeric", length: expanded.length };
    }

    if (!/^S?[9Z,]*(?:[V.][9Z]*)?$/.test(expanded) || !/[9Z]/.test(expanded)) {
        throw SyntaxFailure("The picture \"" + source + "\" is not supported", line);
    }

    var mask = expanded.replace(/^S/, ""),
        parts = mask.split(/[V.]/);

    return {
        type: "numeric",
        signed: expanded[0] === "S",
        mask: mask,
        digits: parts[0].replace(/,/g, "").length,
        scale: (parts[1] || "").length,
        edited: /[Z.,]/.test(mask),
        length: mask.replace("V", "").length
    };
}

/**
 * Parse
 * Parses COBOL source code.
 *
 * @name Parse
 * @function
 * @param {String} source The COBOL source code.
 * @return {Object} The parsed program, which can be run by `Execute`.
 */
function Parse(source) {

    var tokens = Tokenize(source),
        pos = 0,
        items = Object.create(null),
        itemList = [],
        labelRefs = [],
        lastRelation = null;

    // Token helpers
    function peek(n) {
        return tokens[pos + (n || 0)];
    }

    function next() {
        return tokens[pos++];
    }

    function describe(token) {
        return token ? " but found \"" + token.value + "\"" : " but reached the end of the program";
    }

    function fail(message, token) {
        token = token || peek() || tokens[tokens.length - 1];
        throw SyntaxFailure(message, token && token.line);
    }

    function isWord(token, words) {
        return !!token && token.type === "word" && (words === undefined || [].concat(words).indexOf(token.upper) !== -1);
    }

    function isOp(token, op) {
        return !!token && token.type === "op" && token.value === op;
    }

    function isPeriod(token) {
        return !!token && token.type === "period";
    }

    function accept(words) {
        return isWord(peek(), words) ? next() : null;
    }

    function expect(words) {
        var token = accept(words);
        if (!token) {
            fail("Expected " + [].concat(words).join(" or ") + describe(peek()));
        }
        return token;
    }

    function expectOp(op) {
        if (!isOp(peek(), op)) {
            fail("Expected \"" + op + "\"" + describe(peek()));
        }
        return next();
    }

    function expectPeriod() {
        if (!isPeriod(peek())) {
            fail("Expected a period" + describe(peek()));
        }
        return next();
    }

    function findDivision(name) {
        for (var i = 0; i < tokens.length - 1; ++i) {
            if (isWord(tokens[i], name) && isWord(tokens[i + 1], "DIVISION")) {
                return i;
            }
        }
        return -1;
    }

    // Data items
    function resolve(token) {
        var item = items[token.upper];
        if (!item) {
            fail("Unknown data item \"" + token.value + "\"", token);
        }
        if (item.ambiguous) {
            fail("The data item \"" + token.value + "\" is defined more than once; qualified names are not supported", token);
        }
        if (isOp(peek(), "(")) {
            fail("Subscripts and reference modification are not supported", peek());
        }
        return item;
    }

    function register(entry) {
        if (!entry.upper) {
            return;
        }
        items[entry.upper] = entry.upper in items ? { ambiguous: true } : entry;
    }

    function isLiteralStart(token) {
        return !!token && (token.type === "str" || token.type === "num" || isWord(token) && token.upper in FIGURATIVES || (isOp(token, "-") || isOp(token, "+")) && !!peek(1) && peek(1).type === "num");
    }

    function isOperandStart(token) {
        return isLiteralStart(token) || isWord(token) && token.upper in items;
    }

    function parseOperand() {
        var token = next();
        if (!token) {
            fail("Unexpected end of program");
        }
        if (token.type === "str") {
            return { kind: "str", value: token.value };
        }
        if (token.type === "num") {
            return { kind: "num", value: Number(token.value), text: token.value };
        }
        if ((isOp(token, "-") || isOp(token, "+")) && peek() && peek().type === "num") {
            var number = next(),
                text = (token.value === "-" ? "-" : "") + number.value;
            return { kind: "num", value: Number(text), text: text };
        }
        if (isWord(token) && token.upper in FIGURATIVES) {
            return { kind: "fig", value: FIGURATIVES[token.upper] };
        }
        if (isWord(token, "FUNCTION")) {
            fail("Intrinsic functions are not supported", token);
        }
        if (isWord(token)) {
            var item = resolve(token);
            if (item.type === "condition") {
                fail("The condition name \"" + token.value + "\" cannot be used as a value", token);
            }
            return { kind: "ref", item: item };
        }
        fail("Expected a literal or a data item" + describe(token), token);
    }

    function parseLiteral() {
        if (!isLiteralStart(peek())) {
            fail("Expected a literal" + describe(peek()));
        }
        return parseOperand();
    }

    function parseOperands() {
        var list = [];
        while (isOperandStart(peek())) {
            list.push(parseOperand());
        }
        if (!list.length) {
            fail("Expected a literal or a data item" + describe(peek()));
        }
        return list;
    }

    function parseTargetList() {
        var list = [];
        if (isWord(peek()) && !(peek().upper in items) && !(peek().upper in FIGURATIVES)) {
            resolve(peek());
        }
        while (isOperandStart(peek())) {
            list.push({ operand: parseOperand(), rounded: !!accept("ROUNDED") });
        }
        if (!list.length) {
            fail("Expected a data item" + describe(peek()));
        }
        return list;
    }

    function toTargets(list, numeric, token) {
        return list.map(function (entry) {
            if (entry.operand.kind !== "ref") {
                fail("Expected a data item as the receiving field", token);
            }
            if (numeric && entry.operand.item.type !== "numeric") {
                fail("The data item \"" + entry.operand.item.name + "\" is not numeric", token);
            }
            return { item: entry.operand.item, rounded: entry.rounded };
        });
    }

    // DATA DIVISION
    function parseData(end) {
        var stack = [],
            lastItem = null;

        while (pos < end) {
            var token = peek();

            if (isWord(token) && isWord(peek(1), "SECTION")) {
                pos += 2;
                expectPeriod();
                continue;
            }

            if (isWord(token, ["FD", "SD", "RD", "CD"])) {
                fail("Files are not supported", token);
            }

            if (token.type !== "num") {
                fail("Expected a level number" + describe(token), token);
            }

            next();

            var level = Number(token.value),
                name = isWord(peek()) && !isWord(peek(), DATA_CLAUSES) ? next() : null,
                entry = {
                    level: level,
                    name: name ? name.value : "FILLER",
                    upper: name && name.upper !== "FILLER" ? name.upper : null,
                    line: token.line,
                    children: [],
                    values: []
                };

            while (!isPeriod(peek())) {
                var clause = peek();
                if (!clause || pos >= end) {
                    fail("Expected a period after the data item \"" + entry.name + "\"", clause);
                }
                if (accept(["PIC", "PICTURE"])) {
                    accept("IS");
                    var pic = next();
                    if (!pic || pic.type !== "pic") {
                        fail("Expected a PICTURE string", pic);
                    }
                    entry.pic = ParsePicture(pic.value, pic.line);
                } else if (accept(["VALUE", "VALUES"])) {
                    accept(["IS", "ARE"]);
                    do {
                        var value = parseLiteral();
                        if (accept(["THRU", "THROUGH"])) {
                            value = { kind: "range", from: value, to: parseLiteral() };
                        }
                        entry.values.push(value);
                    } while (isLiteralStart(peek()));
                } else if (accept("USAGE")) {
                    accept("IS");
                    expect(USAGES);
                } else if (!accept(USAGES)) {
                    fail("The \"" + clause.value + "\" clause is not supported", clause);
                }
            }
            next();

            if (level === 88) {
                if (!lastItem) {
                    fail("A level 88 condition must follow a data item", token);
                }
                if (!entry.values.length) {
                    fail("The condition \"" + entry.name + "\" needs a VALUE", token);
                }
                entry.type = "condition";
                entry.parent = lastItem;
                register(entry);
                continue;
            }

            if (level === 66 || level < 1 || level > 49 && level !== 77) {
                fail("The level number " + level + " is not supported", token);
            }

            if (level === 1 || level === 77) {
                stack = [];
            } else {
                while (stack.length && stack[stack.length - 1].level >= level) {
                    stack.pop();
                }
            }

            entry.parent = stack[stack.length - 1] || null;
            if (entry.parent) {
                if (entry.parent.pic) {
                    fail("The data item \"" + entry.parent.name + "\" has a PICTURE, so it cannot contain other items", token);
                }
                entry.parent.children.push(entry);
            }

            stack.push(entry);
            lastItem = entry;
            itemList.push(entry);
            register(entry);
        }

        itemList.forEach(function (item) {
            if (item.pic) {
                item.type = item.pic.type;
            } else if (item.children.length) {
                item.type = "group";
            } else {
                throw SyntaxFailure("The data item \"" + item.name + "\" needs a PICTURE", item.line);
            }
        });
    }

    // Arithmetic expressions
    function parsePrimary() {
        if (isOp(peek(), "(")) {
            next();
            var expr = parseExpr();
            expectOp(")");
            return expr;
        }
        return parseOperand();
    }

    function parseUnary() {
        if (isOp(peek(), "-") || isOp(peek(), "+")) {
            var op = next().value,
                arg = parseUnary();
            return op === "-" ? { kind: "neg", arg: arg } : arg;
        }
        return parsePrimary();
    }

    function parseFactor() {
        var base = parseUnary();
        if (isOp(peek(), "**")) {
            next();
            return { kind: "bin", op: "**", left: base, right: parseFactor() };
        }
        return base;
    }

    function parseTerm() {
        var left = parseFactor();
        while (isOp(peek(), "*") || isOp(peek(), "/")) {
            left = { kind: "bin", op: next().value, left: left, right: parseFactor() };
        }
        return left;
    }

    function parseExpr() {
        var left = parseTerm();
        while (isOp(peek(), "+") || isOp(peek(), "-")) {
            left = { kind: "bin", op: next().value, left: left, right: parseTerm() };
        }
        return left;
    }

    // Conditions
    function parseRelOp() {
        var token = peek();
        if (token && token.type === "op" && ["=", "<", ">", "<=", ">=", "<>"].indexOf(token.value) !== -1) {
            return next().value;
        }
        if (accept("EQUAL")) {
            accept("TO");
            return "=";
        }
        var relation = accept(["GREATER", "LESS"]);
        if (relation) {
            var op = relation.upper === "GREATER" ? ">" : "<";
            accept("THAN");
            if (isWord(peek(), "OR") && isWord(peek(1), "EQUAL")) {
                pos += 2;
                accept("TO");
                op += "=";
            }
            return op;
        }
        return null;
    }

    function parseRelation() {
        var left = parseExpr(),
            negate = false;

        accept("IS");
        negate = !!accept("NOT");

        var cls = accept(["NUMERIC", "ALPHABETIC", "ALPHABETIC-UPPER", "ALPHABETIC-LOWER", "POSITIVE", "NEGATIVE", "ZERO", "ZEROS", "ZEROES"]);
        if (cls) {
            return { kind: "class", left: left, cls: /^ZERO/.test(cls.upper) ? "ZERO" : cls.upper, negate: negate };
        }

        var op = parseRelOp();
        if (!op) {
            fail("Expected a relational operator" + describe(peek()));
        }

        lastRelation = { kind: "rel", left: left, op: op, negate: negate, right: parseExpr() };
        return lastRelation;
    }

    function parseSimpleCondition() {
        var start = pos,
            token = peek();

        if (isWord(token) && items[token.upper] && items[token.upper].type === "condition") {
            next();
            return { kind: "cond88", item: items[token.upper] };
        }

        if (isOp(token, "(")) {
            try {
                return parseRelation();
            } catch (e) {
                pos = start + 1;
                var inner = parseOr();
                expectOp(")");
                return inner;
            }
        }

        try {
            return parseRelation();
        } catch (e) {
            // Abbreviated combined relation, e.g. `X = 1 OR 2`
            if (!lastRelation) {
                throw e;
            }
            pos = start;
            return { kind: "rel", left: lastRelation.left, op: lastRelation.op, negate: lastRelation.negate, right: parseExpr() };
        }
    }

    function parseNot() {
        if (accept("NOT")) {
            return { kind: "not", arg: parseNot() };
        }
        return parseSimpleCondition();
    }

    function parseAnd() {
        var left = parseNot();
        while (accept("AND")) {
            left = { kind: "and", left: left, right: parseNot() };
        }
        return left;
    }

    function parseOr() {
        var left = parseAnd();
        while (accept("OR")) {
            left = { kind: "or", left: left, right: parseAnd() };
        }
        return left;
    }

    function parseCondition() {
        var saved = lastRelation;
        lastRelation = null;
        var condition = parseOr();
        lastRelation = saved;
        return condition;
    }

    // Statements
    var STATEMENTS = {
        ACCEPT: function () {
            var token = next(),
                item = isWord(token) ? resolve(token) : fail("Expected a data item" + describe(token), token),
                from = null;

            if (item.type === "condition") {
                fail("Cannot ACCEPT into the condition \"" + item.name + "\"", token);
            }

            if (accept("FROM")) {
                from = expect(ACCEPT_SOURCES).upper;
                if (from === "DATE" && accept("YYYYMMDD") || from === "DAY" && accept("YYYYDDD")) {
                    from += "-LONG";
                }
            }

            return { type: "accept", item: item, from: from };
        },
        ADD: function (verb) {
            var sources = parseOperands();
            if (accept("TO")) {
                var list = parseTargetList();
                if (accept("GIVING")) {
                    return { type: "add", sources: sources.concat(list.map(function (e) { return e.operand; })), giving: toTargets(parseTargetList(), true, verb) };
                }
                return { type: "add", sources: sources, targets: toTargets(list, true, verb) };
            }
            expect("GIVING");
            return { type: "add", sources: sources, giving: toTargets(parseTargetList(), true, verb) };
        },
        CALL: function () {
            var name = next();
            if (!name || name.type !== "str" || SLEEP_CALLS.indexOf(name.value.toUpperCase()) === -1) {
                fail("CALL " + (name ? name.value : "") + " is not supported", name);
            }
            if (accept("USING")) {
                while (true) {
                    if (accept(["BY", "CONTENT", "REFERENCE", "VALUE"])) {
                        continue;
                    }
                    if (isOperandStart(peek())) {
                        parseOperand();
                        continue;
                    }
                    break;
                }
            }
            return { type: "continue" };
        },
        COMPUTE: function (verb) {
            var targets = toTargets(parseTargetList(), true, verb);
            if (!accept("EQUAL")) {
                expectOp("=");
            }
            return { type: "compute", targets: targets, expr: parseExpr() };
        },
        CONTINUE: function () {
            return { type: "continue" };
        },
        DISPLAY: function () {
            var node = { type: "display", values: parseOperands(), upon: null, advancing: true };
            if (accept("UPON")) {
                node.upon = expect(["CONSOLE", "SYSOUT", "STDOUT", "SYSERR", "STDERR"]).upper;
            }
            if (accept("WITH") || isWord(peek(), "NO")) {
                expect("NO");
                expect("ADVANCING");
                node.advancing = false;
            }
            return node;
        },
        DIVIDE: function (verb) {
            var first = parseOperand(),
                node = { type: "divide" };

            if (accept("INTO")) {
                var list = parseTargetList();
                if (!accept("GIVING")) {
                    node.divisor = first;
                    node.targets = toTargets(list, true, verb);
                    return node;
                }
                node.divisor = first;
                node.dividend = list[0].operand;
            } else {
                expect("BY");
                node.dividend = first;
                node.divisor = parseOperand();
                expect("GIVING");
            }

            node.giving = toTargets(parseTargetList(), true, verb);
            if (accept("REMAINDER")) {
                node.remainder = toTargets(parseTargetList(), true, verb)[0];
            }
            return node;
        },
        EVALUATE: function () {
            var subject = accept("TRUE") ? null : parseExpr(),
                branches = [],
                tests = [];

            while (accept("WHEN")) {
                if (accept("OTHER")) {
                    branches.push({ other: true, body: parseStatements() });
                    continue;
                }

                if (subject) {
                    var test = { negate: !!accept("NOT"), from: parseExpr(), to: null };
                    if (accept(["THRU", "THROUGH"])) {
                        test.to = parseExpr();
                    }
                    tests.push(test);
                } else {
                    tests.push(parseCondition());
                }

                var body = parseStatements();
                if (!body.length && isWord(peek(), "WHEN")) {
                    continue;
                }
                branches.push({ tests: tests, body: body });
                tests = [];
            }

            if (tests.length) {
                branches.push({ tests: tests, body: [] });
            }

            accept("END-EVALUATE");
            return { type: "evaluate", subject: subject, branches: branches };
        },
        EXIT: function () {
            if (accept("PROGRAM")) {
                return { type: "stop" };
            }
            var scope = accept(["PARAGRAPH", "SECTION", "PERFORM"]);
            if (!scope) {
                return { type: "continue" };
            }
            if (scope.upper === "PERFORM" && accept("CYCLE")) {
                return { type: "exit", scope: "cycle" };
            }
            return { type: "exit", scope: scope.upper.toLowerCase() };
        },
        GO: function () {
            accept("TO");
            var target = next();
            if (!isWord(target)) {
                fail("Expected a paragraph name" + describe(target), target);
            }
            if (isWord(peek(), "DEPENDING")) {
                fail("GO TO ... DEPENDING ON is not supported", peek());
            }
            labelRefs.push(target);
            return { type: "goto", target: target.upper };
        },
        GOBACK: function () {
            return { type: "stop" };
        },
        IF: function () {
            var node = { type: "if", cond: parseCondition(), then: [], otherwise: [] };
            accept("THEN");
            node.then = parseStatements();
            if (accept("ELSE")) {
                node.otherwise = parseStatements();
            }
            accept("END-IF");
            return node;
        },
        INITIALIZE: function () {
            var list = [];
            while (isWord(peek()) && peek().upper in items) {
                list.push(resolve(next()));
            }
            if (!list.length) {
                fail("Expected a data item" + describe(peek()));
            }
            return { type: "initialize", items: list };
        },
        MOVE: function (verb) {
            if (isWord(peek(), ["CORRESPONDING", "CORR"])) {
                fail("MOVE CORRESPONDING is not supported", peek());
            }
            var source = parseOperand();
            expect("TO");
            return { type: "move", source: source, targets: toTargets(parseTargetList(), false, verb) };
        },
        MULTIPLY: function (verb) {
            var factor = parseOperand();
            expect("BY");
            var list = parseTargetList();
            if (accept("GIVING")) {
                return { type: "multiply", factor: factor, operand: list[0].operand, giving: toTargets(parseTargetList(), true, verb) };
            }
            return { type: "multiply", factor: factor, targets: toTargets(list, true, verb) };
        },
        PERFORM: function () {
            var node = { type: "perform" },
                token = peek();

            // Out-of-line: PERFORM paragraph [THRU paragraph]
            if (isWord(token) && !(token.upper in items) && ["UNTIL", "VARYING", "WITH", "TEST"].indexOf(token.upper) === -1 && !isWord(peek(1), "TIMES") && VERBS.indexOf(token.upper) === -1 && !/^END-/.test(token.upper)) {
                next();
                labelRefs.push(token);
                node.target = token.upper;
                if (accept(["THRU", "THROUGH"])) {
                    var thru = next();
                    if (!isWord(thru)) {
                        fail("Expected a paragraph name" + describe(thru), thru);
                    }
                    labelRefs.push(thru);
                    node.thru = thru.upper;
                }
            }

            if (isOperandStart(peek()) && isWord(peek(1), "TIMES")) {
                node.times = parseOperand();
                next();
            } else {
                if (accept("WITH")) {
                    expect("TEST");
                    node.testAfter = expect(["BEFORE", "AFTER"]).upper === "AFTER";
                } else if (accept("TEST")) {
                    node.testAfter = expect(["BEFORE", "AFTER"]).upper === "AFTER";
                }
                if (accept("VARYING")) {
                    var counter = next();
                    if (!isWord(counter)) {
                        fail("Expected a data item" + describe(counter), counter);
                    }
                    node.varying = { item: resolve(counter) };
                    if (node.varying.item.type !== "numeric") {
                        fail("The data item \"" + counter.value + "\" is not numeric", counter);
                    }
                    expect("FROM");
                    node.varying.from = parseExpr();
                    expect("BY");
                    node.varying.by = parseExpr();
                    expect("UNTIL");
                    node.until = parseCondition();
                    if (isWord(peek(), "AFTER")) {
                        fail("PERFORM VARYING ... AFTER is not supported", peek());
                    }
                } else if (accept("UNTIL")) {
                    node.until = parseCondition();
                }
            }

            if (!node.target) {
                node.body = parseStatements();
                expect("END-PERFORM");
            }

            return node;
        },
        SET: function (verb) {
            var token = next();
            if (!isWord(token)) {
                fail("Expected a data item" + describe(token), token);
            }
            var item = resolve(token);
            if (item.type === "condition") {
                expect("TO");
                expect("TRUE");
                return { type: "set-true", item: item };
            }
            var direction = accept(["UP", "DOWN"]);
            if (direction) {
                expect("BY");
                if (item.type !== "numeric") {
                    fail("The data item \"" + item.name + "\" is not numeric", token);
                }
                return { type: "set-by", item: item, sign: direction.upper === "UP" ? 1 : -1, by: parseExpr() };
            }
            expect("TO");
            return { type: "move", source: parseOperand(), targets: toTargets([{ operand: { kind: "ref", item: item } }], false, verb) };
        },
        STOP: function () {
            expect("RUN");
            return { type: "stop" };
        },
        SUBTRACT: function (verb) {
            var sources = parseOperands();
            expect("FROM");
            var list = parseTargetList();
            if (accept("GIVING")) {
                return { type: "subtract", sources: sources, operand: list[0].operand, giving: toTargets(parseTargetList(), true, verb) };
            }
            return { type: "subtract", sources: sources, targets: toTargets(list, true, verb) };
        }
    };

    function parseStatement() {
        var token = next();
        if (!isWord(token)) {
            fail("Expected a statement" + describe(token), token);
        }
        var parser = STATEMENTS[token.upper];
        if (!parser) {
            fail("The \"" + token.value + "\" statement is not supported", token);
        }
        var node = parser(token);
        node.line = token.line;
        if (["IF", "EVALUATE", "PERFORM"].indexOf(token.upper) === -1) {
            accept("END-" + token.upper);
        }
        return node;
    }

    // Reads statements until a period, ELSE, WHEN or a scope terminator
    function parseStatements() {
        var list = [],
            token = null;
        while ((token = peek()) && !isPeriod(token) && !isWord(token, ["ELSE", "WHEN"]) && !(isWord(token) && /^END-/.test(token.upper)) && !(isWord(token, "END") && isWord(peek(1), "PROGRAM"))) {
            list.push(parseStatement());
        }
        return list;
    }

    // PROCEDURE DIVISION
    function parseProcedure() {
        var statements = [],
            labels = Object.create(null),
            order = [];

        function addLabel(token, kind) {
            if (token.upper in labels) {
                fail("The paragraph \"" + token.value + "\" is defined more than once", token);
            }
            labels[token.upper] = { name: token.value, kind: kind, start: statements.length };
            order.push(labels[token.upper]);
        }

        while (pos < tokens.length) {
            var token = peek();
            if (isWord(token, "END") && isWord(peek(1), "PROGRAM")) {
                break;
            }
            if (isPeriod(token)) {
                next();
                continue;
            }
            if (isWord(token) && isWord(peek(1), "SECTION")) {
                pos += 2;
                expectPeriod();
                addLabel(token, "section");
                continue;
            }
            if (isWord(token) && isPeriod(peek(1)) && VERBS.indexOf(token.upper) === -1) {
                pos += 2;
                addLabel(token, "paragraph");
                continue;
            }
            Array.prototype.push.apply(statements, parseStatements());
            if (pos < tokens.length && !(isWord(peek(), "END") && isWord(peek(1), "PROGRAM"))) {
                expectPeriod();
            }
        }

        labelRefs.forEach(function (token) {
            if (!(token.upper in labels)) {
                fail("Unknown paragraph \"" + token.value + "\"", token);
            }
        });

        // Where each paragraph and section ends
        function nextStart(index, kind) {
            var end = statements.length;
            order.forEach(function (label) {
                if (label.start > index && label.start < end && (!kind || label.kind === kind)) {
                    end = label.start;
                }
            });
            return end;
        }

        order.forEach(function (label, i) {
            var following = order.slice(i + 1).filter(function (other) {
                return label.kind === "paragraph" || other.kind === "section";
            })[0];
            label.end = following ? following.start : statements.length;
        });

        return {
            statements: statements,
            labels: labels,
            paragraphEnd: statements.map(function (s, i) { return nextStart(i); }),
            sectionEnd: statements.map(function (s, i) { return nextStart(i, "section"); })
        };
    }

    var dataStart = findDivision("DATA"),
        procedureStart = findDivision("PROCEDURE");

    if (procedureStart === -1) {
        throw SyntaxFailure("Missing PROCEDURE DIVISION");
    }

    if (dataStart !== -1 && dataStart < procedureStart) {
        pos = dataStart + 2;
        expectPeriod();
        parseData(procedureStart);
    }

    // PROCEDURE DIVISION [USING ...] [RETURNING ...].
    pos = procedureStart + 2;
    while (peek() && !isPeriod(peek())) {
        next();
    }
    expectPeriod();

    var program = parseProcedure();
    program.items = itemList;
    return program;
}

/* Runtime helpers */

function Pad(text, length) {
    return text.length >= length ? text.slice(0, length) : text + " ".repeat(length - text.length);
}

function ItemLength(item) {
    if (item.type === "group") {
        return item.children.reduce(function (sum, child) {
            return sum + ItemLength(child);
        }, 0);
    }
    return item.pic.length;
}

function ParseNumber(text) {
    var n = Number(String(text).trim());
    return isNaN(n) ? 0 : n;
}

/**
 * FormatNumber
 * Formats the value of a numeric item following its picture.
 *
 * @name FormatNumber
 * @function
 * @param {Object} item The numeric item.
 * @param {Boolean} forDisplay Whether to format it for `DISPLAY` (like GnuCOBOL's pretty-display): signed items get a `+` or `-` prefix and the implied decimal point is shown.
 * @return {String} The formatted value.
 */
function FormatNumber(item, forDisplay) {
    var pic = item.pic,
        size = pic.digits + pic.scale,
        digits = String(Math.round(Math.abs(item.value) * Math.pow(10, pic.scale))),
        out = "",
        index = 0,
        suppress = true,
        afterPoint = false;

    digits = digits.length > size ? digits.slice(-size) : "0".repeat(size - digits.length) + digits;

    pic.mask.split("").forEach(function (c) {
        if (c === "V") {
            afterPoint = true;
            if (forDisplay) {
                suppress = false;
                out += ".";
            }
        } else if (c === ".") {
            afterPoint = true;
            suppress = false;
            out += ".";
        } else if (c === ",") {
            out += suppress ? " " : ",";
        } else if (c === "Z" && suppress && !afterPoint && digits[index] === "0") {
            out += " ";
            ++index;
        } else {
            suppress = false;
            out += digits[index++];
        }
    });

    if (pic.signed && forDisplay) {
        out = (item.value < 0 ? "-" : "+") + out;
    }

    return out;
}

function Storage(item) {
    if (item.type === "group") {
        return item.children.map(Storage).join("");
    }
    if (item.type === "numeric") {
        return FormatNumber(item, false);
    }
    return item.value;
}

function StoreNumber(item, n, rounded) {
    var pic = item.pic,
        factor = Math.pow(10, pic.scale);

    if (!isFinite(n)) {
        throw new Error("Invalid numeric result for \"" + item.name + "\"");
    }

    // toPrecision drops floating point noise (e.g. 1.15 * 100 = 114.99999999999999)
    var scaled = Number((n * factor).toPrecision(15));
    scaled = rounded ? Math.sign(scaled) * Math.round(Math.abs(scaled)) : Math.trunc(scaled);
    scaled %= Math.pow(10, pic.digits + pic.scale);
    if (!pic.signed) {
        scaled = Math.abs(scaled);
    }

    item.value = (scaled || 0) / factor;
}

function SetStorage(item, text) {
    if (item.type === "group") {
        var offset = 0;
        text = Pad(text, ItemLength(item));
        item.children.forEach(function (child) {
            var length = ItemLength(child);
            SetStorage(child, text.substr(offset, length));
            offset += length;
        });
    } else if (item.type === "alphanumeric") {
        item.value = Pad(text, item.pic.length);
    } else if (item.pic.edited) {
        StoreNumber(item, ParseNumber(text));
    } else {
        StoreNumber(item, Number(text.replace(/\D/g, "0") || "0") / Math.pow(10, item.pic.scale));
    }
}

function Move(value, item) {
    if (item.type === "numeric") {
        if (value.fig !== undefined) {
            return StoreNumber(item, 0);
        }
        return StoreNumber(item, value.n !== undefined ? value.n : ParseNumber(value.s));
    }
    SetStorage(item, value.fig !== undefined ? value.fig.repeat(ItemLength(item)) : value.s);
}

function Clear(item) {
    if (item.type === "group") {
        item.children.forEach(Clear);
    } else if (item.type === "numeric") {
        item.value = 0;
    } else {
        item.value = " ".repeat(item.pic.length);
    }
}

function Reset(item) {
    if (item.type === "group") {
        item.children.forEach(Reset);
    } else {
        Clear(item);
    }
    if (item.values.length) {
        Move(Evaluate(item.values[0]), item);
    }
}

function ToNumber(value) {
    if (value.n !== undefined) {
        return value.n;
    }
    var text = value.s.trim();
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(text)) {
        return Number(text);
    }
    throw new Error("The value \"" + value.s + "\" is not numeric");
}

/**
 * Evaluate
 * Evaluates an operand or an arithmetic expression.
 *
 * @name Evaluate
 * @function
 * @param {Object} node The expression node.
 * @return {Object} The value: `n` (number), `s` (text) and/or `fig` (figurative constant character).
 */
function Evaluate(node) {
    switch (node.kind) {
        case "num":
            return { n: node.value, s: node.text.replace(/^[+-]/, "") };
        case "str":
            return { s: node.value };
        case "fig":
            return node.value === "0" ? { fig: "0", n: 0 } : { fig: node.value };
        case "ref":
            return node.item.type === "numeric" ? { n: node.item.value, s: Storage(node.item) } : { s: Storage(node.item) };
        case "neg":
            var negated = -ToNumber(Evaluate(node.arg));
            return { n: negated, s: String(Math.abs(negated)) };
        case "bin":
            var a = ToNumber(Evaluate(node.left)),
                b = ToNumber(Evaluate(node.right)),
                result = 0;
            switch (node.op) {
                case "+": result = a + b; break;
                case "-": result = a - b; break;
                case "*": result = a * b; break;
                case "**": result = Math.pow(a, b); break;
                case "/":
                    if (b === 0) {
                        throw new Error("Division by zero");
                    }
                    result = a / b;
                    break;
            }
            return { n: result, s: String(Math.abs(result)) };
    }
    throw new Error("Unknown expression");
}

function Compare(a, b) {
    if (a.n !== undefined && b.n !== undefined) {
        return a.n < b.n ? -1 : a.n > b.n ? 1 : 0;
    }
    var length = Math.max(a.fig === undefined ? a.s.length : 1, b.fig === undefined ? b.s.length : 1),
        x = a.fig !== undefined ? a.fig.repeat(length) : Pad(a.s, length),
        y = b.fig !== undefined ? b.fig.repeat(length) : Pad(b.s, length);
    return x < y ? -1 : x > y ? 1 : 0;
}

function ConditionHolds(condition) {
    var value = Evaluate({ kind: "ref", item: condition.parent });
    return condition.values.some(function (expected) {
        if (expected.kind === "range") {
            return Compare(value, Evaluate(expected.from)) >= 0 && Compare(value, Evaluate(expected.to)) <= 0;
        }
        return Compare(value, Evaluate(expected)) === 0;
    });
}

function Test(cond) {
    var result = false,
        value = null;

    switch (cond.kind) {
        case "or":
            return Test(cond.left) || Test(cond.right);
        case "and":
            return Test(cond.left) && Test(cond.right);
        case "not":
            return !Test(cond.arg);
        case "cond88":
            return ConditionHolds(cond.item);
        case "class":
            value = Evaluate(cond.left);
            switch (cond.cls) {
                case "NUMERIC":
                    result = value.n !== undefined || /^\d+$/.test(value.s);
                    break;
                case "ALPHABETIC":
                    result = value.n === undefined && value.fig === undefined && /^[A-Za-z ]*$/.test(value.s);
                    break;
                case "ALPHABETIC-UPPER":
                    result = value.n === undefined && value.fig === undefined && /^[A-Z ]*$/.test(value.s);
                    break;
                case "ALPHABETIC-LOWER":
                    result = value.n === undefined && value.fig === undefined && /^[a-z ]*$/.test(value.s);
                    break;
                case "POSITIVE":
                    result = ToNumber(value) > 0;
                    break;
                case "NEGATIVE":
                    result = ToNumber(value) < 0;
                    break;
                case "ZERO":
                    result = ToNumber(value) === 0;
                    break;
            }
            return cond.negate ? !result : result;
        case "rel":
            var c = Compare(Evaluate(cond.left), Evaluate(cond.right));
            switch (cond.op) {
                case "=": result = c === 0; break;
                case "<>": result = c !== 0; break;
                case "<": result = c < 0; break;
                case ">": result = c > 0; break;
                case "<=": result = c <= 0; break;
                case ">=": result = c >= 0; break;
            }
            return cond.negate ? !result : result;
    }
    throw new Error("Unknown condition");
}

function DisplayText(node) {
    if (node.kind === "ref" && node.item.type === "numeric") {
        return FormatNumber(node.item, true);
    }
    if (node.kind === "num") {
        return node.text;
    }
    var value = Evaluate(node);
    return value.fig !== undefined ? value.fig : value.s;
}

function Sum(operands) {
    return operands.reduce(function (sum, operand) {
        return sum + ToNumber(Evaluate(operand));
    }, 0);
}

function Digits(n, length) {
    return String(n).padStart(length, "0");
}

/**
 * Execute
 * Runs a parsed program.
 *
 * @name Execute
 * @function
 * @param {Object} program The program returned by `Parse`.
 * @param {Object} io An object containing the following fields:
 *
 *  - `args` (Array): The command line arguments.
 *  - `read` (Function): Returns the next line of the standard input.
 *  - `write` (Function): Writes text to the standard output.
 *  - `error` (Function): Writes text to the standard error.
 */
function Execute(program, io) {
    var statements = program.statements,
        labels = program.labels,
        argIndex = 0;

    program.items.forEach(function (item) {
        if (!item.parent) {
            Reset(item);
        }
    });

    function acceptValue(from) {
        var now = new Date(),
            yearStart = new Date(now.getFullYear(), 0, 1),
            dayOfYear = Math.floor((now - yearStart) / 86400000) + 1;

        switch (from) {
            case "ARGUMENT-VALUE":
                return argIndex < io.args.length ? String(io.args[argIndex++]) : "";
            case "COMMAND-LINE":
                return io.args.join(" ");
            case "DATE":
                return Digits(now.getFullYear() % 100, 2) + Digits(now.getMonth() + 1, 2) + Digits(now.getDate(), 2);
            case "DATE-LONG":
                return Digits(now.getFullYear(), 4) + Digits(now.getMonth() + 1, 2) + Digits(now.getDate(), 2);
            case "DAY":
                return Digits(now.getFullYear() % 100, 2) + Digits(dayOfYear, 3);
            case "DAY-LONG":
                return Digits(now.getFullYear(), 4) + Digits(dayOfYear, 3);
            case "DAY-OF-WEEK":
                return String(now.getDay() || 7);
            case "TIME":
                return Digits(now.getHours(), 2) + Digits(now.getMinutes(), 2) + Digits(now.getSeconds(), 2) + Digits(Math.floor(now.getMilliseconds() / 10), 2);
            default:
                return io.read();
        }
    }

    function run(list) {
        list.forEach(exec);
    }

    function runRange(start, end) {
        var pc = start;
        while (pc < end) {
            try {
                exec(statements[pc]);
                ++pc;
            } catch (e) {
                if (e instanceof Jump) {
                    if (e.kind === "goto" && labels[e.target].start >= start && labels[e.target].start <= end) {
                        pc = labels[e.target].start;
                        continue;
                    }
                    if (e.kind === "paragraph" || e.kind === "section") {
                        pc = (e.kind === "paragraph" ? program.paragraphEnd : program.sectionEnd)[pc];
                        continue;
                    }
                }
                throw e;
            }
        }
    }

    function perform(s) {
        // Runs the body once; returns false when EXIT PERFORM leaves the loop
        function iteration() {
            try {
                if (s.target) {
                    runRange(labels[s.target].start, labels[s.thru || s.target].end);
                } else {
                    run(s.body);
                }
            } catch (e) {
                if (!s.target && e instanceof Jump && (e.kind === "cycle" || e.kind === "perform")) {
                    return e.kind === "cycle";
                }
                throw e;
            }
            return true;
        }

        function loop(step) {
            while (true) {
                if (!s.testAfter && Test(s.until)) {
                    break;
                }
                if (!iteration() || s.testAfter && Test(s.until)) {
                    break;
                }
                if (step) {
                    step();
                }
            }
        }

        if (s.times) {
            for (var i = 0, n = ToNumber(Evaluate(s.times)); i < n; ++i) {
                if (!iteration()) {
                    break;
                }
            }
        } else if (s.varying) {
            var counter = s.varying.item;
            StoreNumber(counter, ToNumber(Evaluate(s.varying.from)));
            loop(function () {
                StoreNumber(counter, counter.value + ToNumber(Evaluate(s.varying.by)));
            });
        } else if (s.until) {
            loop();
        } else {
            iteration();
        }
    }

    function exec(s) {
        var total = 0;
        switch (s.type) {
            case "display":
                var text = s.values.map(DisplayText).join("") + (s.advancing ? "\n" : "");
                if (s.upon === "SYSERR" || s.upon === "STDERR") {
                    io.error(text);
                } else {
                    io.write(text);
                }
                break;
            case "move":
                var value = Evaluate(s.source);
                s.targets.forEach(function (target) {
                    Move(value, target.item);
                });
                break;
            case "add":
                total = Sum(s.sources);
                (s.giving || s.targets).forEach(function (target) {
                    StoreNumber(target.item, s.giving ? total : target.item.value + total, target.rounded);
                });
                break;
            case "subtract":
                total = Sum(s.sources);
                if (s.giving) {
                    var minuend = ToNumber(Evaluate(s.operand));
                    s.giving.forEach(function (target) {
                        StoreNumber(target.item, minuend - total, target.rounded);
                    });
                } else {
                    s.targets.forEach(function (target) {
                        StoreNumber(target.item, target.item.value - total, target.rounded);
                    });
                }
                break;
            case "multiply":
                var factor = ToNumber(Evaluate(s.factor));
                if (s.giving) {
                    var product = factor * ToNumber(Evaluate(s.operand));
                    s.giving.forEach(function (target) {
                        StoreNumber(target.item, product, target.rounded);
                    });
                } else {
                    s.targets.forEach(function (target) {
                        StoreNumber(target.item, target.item.value * factor, target.rounded);
                    });
                }
                break;
            case "divide":
                var divisor = ToNumber(Evaluate(s.divisor));
                if (divisor === 0) {
                    throw new Error("Division by zero");
                }
                if (s.targets) {
                    s.targets.forEach(function (target) {
                        StoreNumber(target.item, target.item.value / divisor, target.rounded);
                    });
                    break;
                }
                var dividend = ToNumber(Evaluate(s.dividend));
                s.giving.forEach(function (target) {
                    StoreNumber(target.item, dividend / divisor, target.rounded);
                });
                if (s.remainder) {
                    StoreNumber(s.remainder.item, dividend - s.giving[0].item.value * divisor);
                }
                break;
            case "compute":
                var result = ToNumber(Evaluate(s.expr));
                s.targets.forEach(function (target) {
                    StoreNumber(target.item, result, target.rounded);
                });
                break;
            case "if":
                run(Test(s.cond) ? s.then : s.otherwise);
                break;
            case "evaluate":
                var subject = s.subject && Evaluate(s.subject);
                for (var i = 0; i < s.branches.length; ++i) {
                    var branch = s.branches[i];
                    var matches = branch.other || branch.tests.some(function (test) {
                        if (!subject) {
                            return Test(test);
                        }
                        var match = test.to ? Compare(subject, Evaluate(test.from)) >= 0 && Compare(subject, Evaluate(test.to)) <= 0 : Compare(subject, Evaluate(test.from)) === 0;
                        return test.negate ? !match : match;
                    });
                    if (matches) {
                        run(branch.body);
                        break;
                    }
                }
                break;
            case "perform":
                perform(s);
                break;
            case "accept":
                Move({ s: acceptValue(s.from) }, s.item);
                break;
            case "initialize":
                s.items.forEach(Clear);
                break;
            case "set-true":
                var first = s.item.values[0];
                Move(Evaluate(first.kind === "range" ? first.from : first), s.item.parent);
                break;
            case "set-by":
                StoreNumber(s.item, s.item.value + s.sign * ToNumber(Evaluate(s.by)));
                break;
            case "stop":
                throw new Jump("stop");
            case "exit":
                throw new Jump(s.scope);
            case "goto":
                throw new Jump("goto", s.target);
            case "continue":
                break;
        }
    }

    try {
        runRange(0, statements.length);
    } catch (e) {
        if (!(e instanceof Jump)) {
            throw e;
        }
        if (e.kind !== "stop") {
            throw new Error("EXIT PERFORM can only be used inside an inline PERFORM");
        }
    }
}

function ReadStream(stream, callback) {
    if (!stream) {
        return process.nextTick(callback, null, "");
    }
    var data = "";
    stream.on("data", function (chunk) {
        data += chunk.toString();
    });
    stream.on("error", callback);
    stream.on("end", function () {
        callback(null, data);
    });
}

/**
 * Interpret
 * Runs COBOL code with the JavaScript interpreter, without `cobc`.
 *
 * @name Interpret
 * @function
 * @param {Function|String|Path} input A function containing a comment with inline COBOL code, the cobol code itself or a path to a COBOL file.
 * @param {Object} options An object containing the following fields:
 *
 *  - `args` (Array): An array of strings to pass to the COBOL program.
 *  - `stdin` (Stream): An optional stream read (until it ends) to answer `ACCEPT` statements.
 *  - `stdout` (Stream): An optional stream the output is written to.
 *  - `stderr` (Stream): An optional stream the `DISPLAY ... UPON SYSERR` output is written to.
 *
 * @param {Function} callback The callback function called with `err` and `stdout`.
 */
function Interpret(input, options, callback) {

    if (typeof options === "function") {
        callback = options;
        options = {};
    }

    options = options || {};
    callback = callback || function () {};

    // Comment
    if (typeof input === "function") {
        input = input.toString();
        input = input.slice(input.indexOf("/*") + 2, input.indexOf("*/"));
    }

    if (typeof input !== "string") {
        return process.nextTick(callback, new Error("Incorrect usage."));
    }

    // File
    if (input.split("\n").length === 1) {
        return Fs.readFile(input, "utf8", function (err, source) {
            if (err) {
                return callback(err);
            }
            Interpret(source, options, callback);
        });
    }

    var program = null;
    try {
        program = Parse(input);
    } catch (e) {
        return process.nextTick(callback, e);
    }

    ReadStream(options.stdin, function (err, stdin) {
        if (err) {
            return callback(err);
        }

        var lines = stdin.split(/\r?\n/),
            stdout = "",
            stderr = "";

        try {
            Execute(program, {
                args: options.args || [],
                read: function () {
                    return lines.length ? lines.shift() : "";
                },
                write: function (text) {
                    if (options.stdout) {
                        options.stdout.write(text);
                    } else {
                        stdout += text;
                    }
                },
                error: function (text) {
                    if (options.stderr) {
                        options.stderr.write(text);
                    } else {
                        stderr += text;
                    }
                }
            });
        } catch (e) {
            return callback(e);
        }

        callback(stderr || null, stdout.replace(/\n$/, ""));
    });
}

Interpret.parse = Parse;
Interpret.execute = Execute;

module.exports = Interpret;
