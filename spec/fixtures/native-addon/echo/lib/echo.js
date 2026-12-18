const binding = require('../build/Release/echo.node');

module.exports = binding.Print;
module.exports.async = binding.PrintAsync;
module.exports.threadsafe = binding.PrintThreadsafe;
module.exports.getModuleFileName = binding.GetModuleFileName;
module.exports.createBufferFromArrayBuffer = binding.CreateBufferFromArrayBuffer;
