## Documentation

You can see below the API reference of this module.

### `Cobol(input, options, callback)` <sup><small><kbd>function</kbd></small></sup>

Runs COBOL code from Node.JS side.

#### Params
- **Function|String|Path** `input`: A function containing a comment with inline COBOL code, the cobol code itself or a path to a COBOL file.
- **Object** `options`: An object containing the following fields:

 - `cwd` (String): Where the COBOL code will run (by default in the current working directory)
 - `args` (Array): An array of strings to pass to the COBOL process.
 - `compileargs` (Object): Use to specificy cobc compiler options
 - `stdin` (Stream): An optional stdin stream used to pipe data to the stdin stream of the COBOL process.
 - `stderr` (Stream): An optional stderr stream used to pipe data to the stdin stream of the COBOL process.
 - `stdeout` (Stream): An optional stdout stream used to pipe data to the stdin stream of the COBOL process.
 - `remove` (Boolean): Should the compiled executable be removed after running, default is true.
 - `precompiled` (Boolean): Run the precompiled executable instead of re-compiling, default is false.
- **Function** `callback`: The callback function called with `err`, `stdout` and `stderr`.

### `CheckCobc(callback)` <sup><small><kbd>function</kbd></small></sup>

Checks if `cobc` exists as executable.

#### Params
- **Function** `callback`: The callback function.

### `Compile(input, options, callback)` <sup><small><kbd>function</kbd></small></sup>

Compiles the cobol file.

#### Params
- **String** `input`: The path to the cobol file.
- **Object** `options`: An object containing the following fields:
- **Function** `callback`: The callback function.

### `Run(path, options, callback)` <sup><small><kbd>function</kbd></small></sup>

Runs the executable output.

#### Params
- **String** `path`: The executable path.
- **Object** `options`: An object containing the following fields:
- **Function** `callback`: The callback function.

### `Move(old, cwd, callback)` <sup><small><kbd>function</kbd></small></sup>

Moves the executable file into another directory.

#### Params
- **String** `old`: The old executable path.
- **String** `cwd`: The destination folder (most probably the current working directory).
- **Function** `callback`: The callback function.

