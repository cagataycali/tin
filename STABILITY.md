# Stability (draft, not in force)

What Tin would promise not to break once this is adopted. Tin is 0.1.0: today anything may change.

1. Source compatibility. A program that compiles with a release compiles with later ones and does the same thing.
2. Renames. A name or spelling that must change becomes a compile error that says the new one, with a fix that
   `tin fix` applies. No silent change of meaning. The error and its fix stay in every later release.
3. Safety only tightens. A capability, approval or taint check may start refusing an unsafe program, with the reason
   and the way out. No release lets a program reach more than it could before without saying so.
4. Records. `tin.lock` files, published packages and recorded tapes written by a release stay readable.
5. Tests are the contract. What `docs/spec` states and the tests assert is promised. Changing what an existing test
   expects is a breaking change and is listed in the release notes.
6. Exceptions. A security or soundness fix may break source. It is listed, with a fix where one edit is enough.
7. Not promised: wording of messages, compiled wasm bytes, performance, the host API (`docs/HOST-API.md`), what a
   model replies, and any name containing `__`.
8. New names. A function added to the standard library never changes what a plain call `f(x)` means in the file that
   declares your `f`: it is still yours, and a program of one file keeps compiling its plain calls. The other cases:
   - `f(x)` where another file of yours declares `f`: if the new function takes as many arguments, this is a compile
     error that says how to name the one meant. So a new library function can stop a program of several files from
     compiling.
   - In a file imported by the main file, a call of an `f` that the main file declares means the library's, with no
     error (a file never reaches into the files it imports).
   - `x.f()` in the file that declares `f` still means yours if yours is not generic and takes `x` and those arguments.
     Otherwise (a generic one, say) a new library method for `x` takes the call over; this can happen with no error.
   - `x.f()` made from another file: a new library method for `x` takes it over, which can happen with no error.
   - A constant or an agent may not have a library function's name, so a new function with that name is a compile
     error for a program that has one.
   A program cannot declare a type or trait name of the prelude, so no type, trait or constant is added to it after the
   first release: new ones go in std modules (`sqlite.Db`). A test holds the list.
