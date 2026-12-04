// Ingest sources: each exports name, loginHelp and async *postings({ cursor, saveCursor, log }).
module.exports = {
  platsbanken: require('./platsbanken'),
  nav: require('./nav'),
  tyomarkkinatori: require('./tyomarkkinatori'),
};
