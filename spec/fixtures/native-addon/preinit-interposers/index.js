const path = require('node:path');

module.exports = {
  preloadPath: path.join(__dirname, 'build', 'Release', 'preinit_interposers.so')
};
