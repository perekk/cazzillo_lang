# Core signature inventory (stage 3)

Core reserved words and their declared signatures, seeded
conceptually into the same definitions structure user
overloads join. A user overload of an extensible word
must mention a user type; redefining a core signature is
a named error. Resolution is by operand types at the
declared priority; ambiguity is a named error.

| word | position/priority | core signature | extensible |
|---|---|---|---|
| `+` `-` | infix 80 | Integer, Integer -> promoted Integer | yes |
| `*` | infix 90 | Integer, Integer -> promoted (Byte*Byte=Number) | yes |
| `/` `mod` | infix 90 | Integer, Integer -> promoted, truncated | yes |
| `<` `<=` `=` `>` `>=` | infix 70 | Integer, Integer -> Bool (core.cazz macros, Integer union) | yes |
| `and` `or` | infix 60/50 | Bool, Bool -> Bool, short-circuit | no |
| `inc` `dec` | prefix | Integer variable/field/element | yes |
| `print` `prin` `print-values` `prin-values` | prefix | any printable (core macros, descriptors) | yes, by type |
| `band` `bor` `bxor` `bnot` `shl` `shr` | infix/prefix | Integer bitwise at type width | no (Decimal refuses) |
| `poke` `peek` | prefix | Addr, Byte / Addr -> Byte | no (Decimal refuses) |
| `at` `change` `#` | infix/postfix | array, index / array -> Number | no |
| casts `!<` `!n` `!l` `!sb` `!sn` `!sl` `!2l` `!s2l` | postfix | Integer -> named type | `!d` is library |
| `not` `!` | prefix/postfix | Bool/Integer -> Bool/Integer | no |

Declared conversion: Integer -> Decimal via `!d` and
mixed operator overloads in `lib/decimal.cazz`; no silent
chaining, no pair explosion.
