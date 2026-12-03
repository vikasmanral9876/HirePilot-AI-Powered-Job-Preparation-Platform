const dns = require("dns");
dns.setServers(["8.8.8.8", "8.8.4.4"]);

const mongoose = require("mongoose");

async function connectToDB(uri = process.env.MONGO_URI) {
  try {
    await mongoose.connect(uri);
    console.log("Connected to Database");
  } catch (err) {
    console.error("Database connection error:", err?.message || err);
    throw err;
  }
}

async function closeDB() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.connection.close(false);
  }
}

module.exports = connectToDB;
module.exports.connectToDB = connectToDB;
module.exports.closeDB = closeDB;