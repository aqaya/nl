const input = require('./lab-input');
module.exports = [...require('./lab-tournament')(input), ...require('./lab-postflop')(input), ...require('./lab-table')(input)];
