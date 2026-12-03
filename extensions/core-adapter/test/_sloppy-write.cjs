// CommonJS without "use strict" is sloppy mode: a write to a non-writable property is dropped silently instead of throwing.
module.exports = function sloppyWrite(o, k, v) {
  o[k] = v;
};
