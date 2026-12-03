require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });
// Ensure offline CI runs without .env never warn or fail during ai.service initialization
if (!process.env.GEMINI_API_KEY && !process.env.GOOGLE_GENAI_API_KEY) {
  process.env.GEMINI_API_KEY = "test-dummy-key-unused";
}

const http = require("http");
const { EventEmitter } = require("events");
const puppeteer = require("puppeteer");
const pdfParse = require("pdf-parse");

const {
  sanitizeAtsResumeHtml,
  prepareAtsResumeHtml,
  detectResumeDensity,
  MAX_RESUME_HTML_LENGTH,
} = require("../src/services/resumeTemplate.service");
const {
  generatePdfFromHtml,
  generateResumePdf,
  isAllowedPuppeteerRequest,
  isValidPdfBuffer,
  DEFAULT_PUPPETEER_TIMEOUTS,
  parseBoundedTimeoutEnv,
  setAiClientForTesting,
  setPuppeteerLauncherForTesting,
  configurePuppeteerTimeoutsForTesting,
  resetPuppeteerTestingHooks,
} = require("../src/services/ai.service");

// Representative HTML fixtures matching Backend/tests/test_samples.js (kept self-contained
// because test_samples.js imports missing ./simulate_density_test).
const htmlA = `
<div class="header">
  <h1 class="name">ARJUN SHARMA</h1>
  <div class="role">Junior Full Stack Developer</div>
  <div class="contact-bar">
    <span>New Delhi, India</span> • <span>+91 98765 43210</span> • <span>arjun.sharma.dev@gmail.com</span> • <span>linkedin.com/in/arjunsharma</span> • <span>github.com/arjunsharma</span>
  </div>
</div>
<section class="section">
  <h2 class="section-title">PROFESSIONAL SUMMARY</h2>
  <p class="summary-text">Performance-driven Junior Full Stack Developer with hands-on proficiency in building scalable web applications using React.js, Node.js, Express.js, and MongoDB. Skilled in architecting secure RESTful APIs, JWT-based authentication, and responsive frontend architectures, with practical experience integrating generative AI APIs (Gemini). Strong foundation in data structures, asynchronous JavaScript, and Git collaboration workflows, committed to writing clean, maintainable code in an Agile environment.</p>
</section>
<section class="section">
  <h2 class="section-title">TECHNICAL SKILLS</h2>
  <div class="skills-grid">
    <div class="skill-item"><strong>Frontend:</strong> JavaScript (ES6+), React.js, React Hooks, HTML5, CSS3, Tailwind CSS, Axios, Vite</div>
    <div class="skill-item"><strong>Backend:</strong> Node.js, Express.js, RESTful APIs, JWT Authentication, bcrypt, Middleware, Asynchronous Programming</div>
    <div class="skill-item"><strong>Databases:</strong> MongoDB, Mongoose, MySQL, Sequelize ORM</div>
    <div class="skill-item"><strong>Tools &amp; Practices:</strong> Git, GitHub, Postman, MongoDB Compass, VS Code, Render, Agile/Scrum Methodologies</div>
  </div>
</section>
<section class="section">
  <h2 class="section-title">KEY PROJECTS</h2>
  <div class="project-item">
    <div class="project-header">
      <span class="project-title">AI Job Preparation Platform</span>
      <span class="project-tech">React.js, Node.js, Express.js, MongoDB, JWT, Gemini API</span>
    </div>
    <ul class="bullets">
      <li>Architected an AI-powered full-stack application analyzing resumes and job descriptions to provide automated interview questions and skill-gap reports using the Google Gemini API.</li>
      <li>Engineered robust authentication with JWT and password encryption with bcrypt, securing client access through React protected routes and Express middleware.</li>
      <li>Designed optimized MongoDB schemas with Mongoose and built modular RESTful endpoints consuming asynchronous API payloads with Axios.</li>
    </ul>
  </div>
  <div class="project-item">
    <div class="project-header">
      <span class="project-title">E-Commerce Web Application</span>
      <span class="project-tech">React.js, Vite, Node.js, Express.js, Sequelize, MySQL, Render</span>
    </div>
    <ul class="bullets">
      <li>Developed an end-to-end responsive e-commerce platform incorporating product catalogs, dynamic shopping cart management, and seamless order checkout workflows.</li>
      <li>Built clean, scalable RESTful micro-endpoints using Node.js and Sequelize ORM for ACID-compliant transactional data handling in MySQL.</li>
      <li>Configured and deployed web services and production builds to Render, managing environment configs and continuous deployment.</li>
    </ul>
  </div>
  <div class="project-item">
    <div class="project-header">
      <span class="project-title">Task Management Web App</span>
      <span class="project-tech">React.js, Node.js, Express.js, MongoDB, Mongoose, Tailwind CSS</span>
    </div>
    <ul class="bullets">
      <li>Built a full-stack task organizer featuring complete CRUD capabilities, multi-status filtering, and responsive UI components styled with Tailwind CSS.</li>
      <li>Implemented custom Express route guards and JWT verification to isolate workspace data per authenticated user profile.</li>
    </ul>
  </div>
</section>
<div class="columns">
  <section class="section">
    <h2 class="section-title">EDUCATION</h2>
    <div class="edu-item">
      <div class="edu-inst">
        <span class="edu-degree">B.Tech in Computer Science and Engineering</span>
        <span>2022 – 2026</span>
      </div>
      <div style="font-size: 8.8pt; color: #4b5563; margin-top: 1px;">ABC Institute of Technology, New Delhi</div>
      <div class="edu-meta">CGPA: 8.1 / 10.0</div>
    </div>
  </section>
  <section class="section">
    <h2 class="section-title">CERTIFICATIONS &amp; ACHIEVEMENTS</h2>
    <ul class="compact-list">
      <li>Problem Solving: Solved 150+ DSA problems across LeetCode &amp; GeeksforGeeks.</li>
      <li>Certifications: Full Stack Web Development &amp; Node.js/Express.js Development.</li>
      <li>Hackathons: Active participant in college-level technical hackathons and coding contests.</li>
    </ul>
  </section>
</div>
`;

const htmlB = `
<div class="header">
  <h1 class="name">PRIYA NAIR</h1>
  <div class="role">FULL STACK JAVASCRIPT DEVELOPER</div>
  <div class="contact-bar">
    <span>Bangalore, India</span> • <a href="mailto:priya.nair@example.com">priya.nair@example.com</a> • <span>+91 91234 56789</span> • <a href="https://linkedin.com/in/priyanair">linkedin.com/in/priyanair</a> • <a href="https://github.com/priyanair">github.com/priyanair</a>
  </div>
</div>
<section class="section">
  <h2 class="section-title">PROFESSIONAL SUMMARY</h2>
  <p class="summary-text">Motivated Software Developer with strong proficiency in React.js, Node.js, Express, and PostgreSQL. Experienced in architecting RESTful APIs and single-page web applications.</p>
</section>
<section class="section">
  <h2 class="section-title">TECHNICAL SKILLS</h2>
  <div class="skills-grid">
    <div class="skill-item"><strong>Languages:</strong> JavaScript (ES6+), TypeScript, SQL, HTML5, CSS3</div>
    <div class="skill-item"><strong>Databases:</strong> PostgreSQL, MongoDB, Prisma ORM, Redis</div>
  </div>
</section>
<section class="section">
  <h2 class="section-title">KEY PROJECTS</h2>
  <div class="project-item">
    <div class="project-header">
      <span class="project-title">CloudNotes – Real-time Note Collaboration</span>
      <span class="project-tech">React • Node.js • Socket.io • MongoDB</span>
    </div>
    <ul class="bullets">
      <li>Engineered a collaborative markdown workspace supporting real-time multi-user sync.</li>
      <li>Implemented RBAC and OAuth2 login via Google and GitHub.</li>
    </ul>
  </div>
  <div class="project-item">
    <div class="project-header">
      <span class="project-title">DevPulse – Developer Community Forum</span>
      <span class="project-tech">Next.js • TypeScript • PostgreSQL • Prisma</span>
    </div>
    <ul class="bullets">
      <li>Architected discussion forum engine with nested comment threads and vote scoring.</li>
      <li>Designed normalized relational schemas in PostgreSQL.</li>
    </ul>
  </div>
  <div class="project-item">
    <div class="project-header">
      <span class="project-title">FinTrack – Personal Budgeting Dashboard</span>
      <span class="project-tech">React • Express.js • Chart.js • MongoDB</span>
    </div>
    <ul class="bullets">
      <li>Developed finance dashboard displaying monthly spending trends.</li>
      <li>Built automated CSV export endpoints.</li>
    </ul>
  </div>
</section>
<div class="columns">
  <section class="section">
    <h2 class="section-title">EDUCATION</h2>
    <div class="edu-item">
      <div class="edu-inst">
        <span class="edu-degree">B.Tech in Information Technology</span>
        <span>2021 – 2025</span>
      </div>
      <div style="font-size: 8.8pt; color: #4b5563; margin-top: 1px;">National Institute of Technology, Karnataka</div>
      <div class="edu-meta">CGPA: 8.4 / 10</div>
    </div>
  </section>
  <section class="section">
    <h2 class="section-title">CERTIFICATIONS</h2>
    <ul class="compact-list">
      <li>AWS Certified Cloud Practitioner</li>
      <li>Meta Frontend Developer Professional Certificate</li>
    </ul>
  </section>
</div>
`;

const htmlC = `
<div class="header">
  <h1 class="name">VIKRAMADITYA SEN</h1>
  <div class="role">Principal Software Architect | Distributed Systems &amp; Cloud Infrastructure</div>
  <div class="contact-bar">
    <span>San Francisco, CA</span> | <span>+1 (555) 345-6789</span> | <span>v.sen@example.com</span> | <span>linkedin.com/in/vsen</span> | <span>github.com/vsen</span>
  </div>
</div>
<section class="section">
  <h2 class="section-title">PROFESSIONAL SUMMARY</h2>
  <p class="summary-text">Accomplished Principal Software Architect and Engineering Leader with 12+ years of experience designing high-throughput distributed architectures, resilient fault-tolerant systems, and enterprise cloud migrations. Proven track record leading multi-disciplinary engineering organizations, driving microservices transitions handling 45K+ RPS, and architecting mission-critical financial platforms managing billions in transactional throughput with 99.999% availability.</p>
</section>
<section class="section">
  <h2 class="section-title">TECHNICAL SKILLS</h2>
  <div class="skills-grid">
    <div class="skill-item"><strong>Architecture &amp; Systems:</strong> Distributed Systems, Microservices, Event-Driven, Raft Consensus, High Availability</div>
    <div class="skill-item"><strong>Languages:</strong> Go, Rust, Java, Scala, Python, C++, SQL, gRPC/Protobuf</div>
    <div class="skill-item"><strong>Cloud &amp; Infrastructure:</strong> Kubernetes, AWS, GCP, Docker, Terraform, CI/CD, eBPF, Prometheus</div>
    <div class="skill-item"><strong>Data &amp; Messaging:</strong> Apache Kafka, Apache Flink, PostgreSQL, DynamoDB, Redis, Cassandra</div>
  </div>
</section>
<section class="section">
  <h2 class="section-title">WORK EXPERIENCE</h2>
  <div class="project-item">
    <div class="project-header">
      <span class="project-title">Principal Software Architect — Stripe Inc.</span>
      <span class="project-tech">San Francisco, CA | 2021 – Present</span>
    </div>
    <ul class="bullets">
      <li>Architected next-generation payment routing engine handling 45,000 requests/sec with a 99.999% SLA and zero single points of failure.</li>
      <li>Led company-wide migration from monolithic Ruby on Rails to Golang/gRPC microservices, slashing p99 latency by 64%.</li>
      <li>Formulated real-time streaming anomaly detection pipelines processing $12B+ in annual transaction volume via Kafka and Apache Flink.</li>
      <li>Mentored 14 Staff/Senior engineers and instituted cross-organization architectural RFC standards across 8 engineering squads.</li>
    </ul>
  </div>
  <div class="project-item">
    <div class="project-header">
      <span class="project-title">Senior Engineering Lead — Uber Technologies</span>
      <span class="project-tech">Seattle, WA | 2017 – 2021</span>
    </div>
    <ul class="bullets">
      <li>Spearheaded global driver dispatch microservice platform operating across 600+ cities in 65 countries with sub-100ms response targets.</li>
      <li>Designed geospatial indexing algorithms leveraging H3 hierarchical spatial indexing, boosting matching efficiency and accuracy by 22%.</li>
      <li>Governed $4.5M annual AWS cloud spend, generating 31% cost reduction via Kubernetes auto-scaling and spot instance optimization.</li>
      <li>Executed zero-downtime horizontal database partitioning strategy across 20TB+ production PostgreSQL relational clusters.</li>
    </ul>
  </div>
  <div class="project-item">
    <div class="project-header">
      <span class="project-title">Senior Software Engineer — Twitter Inc.</span>
      <span class="project-tech">Seattle, WA | 2014 – 2017</span>
    </div>
    <ul class="bullets">
      <li>Engineered distributed event-bus pipelines processing 500M+ daily tweets using Apache Kafka, Finagle, and Scala.</li>
      <li>Re-architected notification delivery topology, eliminating processing bottlenecks and reducing queue backlog latency by 75%.</li>
      <li>Standardized enterprise OAuth2 and SAML authentication protocols across tier-1 internal engineering infrastructure.</li>
    </ul>
  </div>
</section>
<section class="section">
  <h2 class="section-title">KEY PROJECTS</h2>
  <div class="project-item">
    <div class="project-header">
      <span class="project-title">Distributed Raft Consensus Key-Value Store</span>
      <span class="project-tech">Rust, Tokio, gRPC, Protobuf, Jepsen</span>
    </div>
    <ul class="bullets">
      <li>Implemented production-ready Raft consensus engine with log compaction, snapshotting, and leader election validated by Jepsen fault-injection tests.</li>
    </ul>
  </div>
  <div class="project-item">
    <div class="project-header">
      <span class="project-title">eBPF-Based OpenTelemetry Performance Tracer</span>
      <span class="project-tech">Go, eBPF, OpenTelemetry, Prometheus</span>
    </div>
    <ul class="bullets">
      <li>Built low-overhead kernel socket metric tracing daemon without SDK overhead, adopted by 2,000+ open-source developers.</li>
    </ul>
  </div>
</section>
<div class="columns">
  <section class="section">
    <h2 class="section-title">EDUCATION</h2>
    <div class="edu-item">
      <div class="edu-inst">
        <span class="edu-degree">M.S. in Computer Science</span>
        <span>2010 – 2012</span>
      </div>
      <div style="font-size: 8.8pt; color: #4b5563;">Stanford University | Stanford, CA</div>
    </div>
    <div class="edu-item" style="margin-top: 4px;">
      <div class="edu-inst">
        <span class="edu-degree">B.S. in Computer Engineering</span>
        <span>2006 – 2010</span>
      </div>
      <div style="font-size: 8.8pt; color: #4b5563;">University of Washington | Seattle, WA</div>
    </div>
  </section>
  <section class="section">
    <h2 class="section-title">PATENTS &amp; PUBLICATIONS</h2>
    <ul class="compact-list">
      <li>US Patent 10,482,192: Dynamic geospatial routing &amp; dispatch partitioning in distributed environments.</li>
      <li>IEEE TPDS: High-throughput fault-tolerant consensus in geographically distributed datacenters.</li>
    </ul>
  </section>
</div>
`;

const results = [];

function record(condition, name, details = "") {
  if (condition) {
    console.log(`[PASS] ${name}${details ? " - " + details : ""}`);
    results.push({ name, status: "PASS" });
  } else {
    console.error(`[FAIL] ${name}${details ? " - " + details : ""}`);
    results.push({ name, status: "FAIL", details });
  }
}

async function runSecurityTests() {
  console.log("=================================================================");
  console.log("   HIREPILOT PHASE 1 TASK 1: HTML SANITIZATION & PUPPETEER TESTS ");
  console.log("=================================================================\n");

  let server;
  let localHits = [];

  try {
    // ── 1. HTML Sanitization Unit Tests ─────────────────────────────────────
    console.log("--- 1. HTML Sanitization Tests ---");

    // 1.1 Script tags removed
    const withScript = `<div class="header"><h1 class="name">JANE DOE</h1></div><script>window.__xss=1;document.body.innerHTML="PWNED";</script><noscript><img src="http://evil.test/x"></noscript>`;
    const cleanScript = sanitizeAtsResumeHtml(withScript);
    record(
      !cleanScript.includes("<script") &&
        !cleanScript.includes("window.__xss") &&
        !cleanScript.includes("<noscript") &&
        cleanScript.includes("JANE DOE"),
      "1. Script tags removed",
    );

    // 1.2 Inline event handlers removed
    const withEvents = `<div class="section" onclick="alert(1)" onmouseover="fetch('http://evil.test')"><p class="summary-text" onload="alert(2)">Summary</p></div>`;
    const cleanEvents = sanitizeAtsResumeHtml(withEvents);
    record(
      !cleanEvents.includes("onclick") &&
        !cleanEvents.includes("onmouseover") &&
        !cleanEvents.includes("onload") &&
        cleanEvents.includes('class="section"') &&
        cleanEvents.includes("Summary"),
      "2. Inline event handlers removed",
    );

    // 1.3 Iframes, objects, and embeds removed
    const withActiveTags = `<div class="section"><iframe src="http://127.0.0.1:8080">fallback</iframe><object data="http://evil.test/x.swf">obj</object><embed src="http://evil.test/y.swf"><svg onload="alert(1)"><text>SVG</text></svg><p>Safe Text</p></div>`;
    const cleanActiveTags = sanitizeAtsResumeHtml(withActiveTags);
    record(
      !cleanActiveTags.includes("<iframe") &&
        !cleanActiveTags.includes("<object") &&
        !cleanActiveTags.includes("<embed") &&
        !cleanActiveTags.includes("<svg") &&
        !cleanActiveTags.includes("fallback") &&
        cleanActiveTags.includes("Safe Text"),
      "3. Iframes, objects, embeds, and SVGs removed",
    );

    // 1.4 Dangerous URL schemes rejected (javascript:, file:, data:, protocol-relative //)
    const withBadUrls = `
      <div class="contact-bar">
        <a href="javascript:alert(1)">BadJS</a>
        <a href="file:///etc/passwd">BadFile</a>
        <a href="data:text/html,<script>alert(1)</script>">BadData</a>
        <a href="//evil.example.com/phish">BadProtoRel</a>
      </div>
    `;
    const cleanBadUrls = sanitizeAtsResumeHtml(withBadUrls);
    record(
      !cleanBadUrls.includes("javascript:") &&
        !cleanBadUrls.includes("file://") &&
        !cleanBadUrls.includes("data:text/html") &&
        !cleanBadUrls.includes("//evil.example.com"),
      "4. Dangerous URL schemes rejected",
    );

    // 1.5 External images, stylesheets, and AI <style> overrides removed
    const withExternalResources = `
      <link rel="stylesheet" href="https://evil.example.com/override.css" />
      <style>body { background: url("http://evil.example.com/bg.png") !important; }</style>
      <img src="https://evil.example.com/track.png" alt="tracker" />
      <div class="header"><h1 class="name">ALEX</h1></div>
    `;
    const cleanExternal = sanitizeAtsResumeHtml(withExternalResources);
    record(
      !cleanExternal.includes("<link") &&
        !cleanExternal.includes("<style") &&
        !cleanExternal.includes("<img") &&
        !cleanExternal.includes("evil.example.com") &&
        cleanExternal.includes("ALEX"),
      "5. External image/stylesheet tags and AI <style> overrides removed",
    );

    // 1.6 Dangerous CSS constructs rejected in inline styles
    const withBadCss = `
      <div style="background: url('http://127.0.0.1/leak'); color: #111827;" class="section">
        <p style="width: expression(alert(1)); font-size: 9pt;">CSS1</p>
        <span style="behavior: url(xss.htc); -moz-binding: url(x.xml);">CSS2</span>
        <span style="background-image: url(https://evil.test/a.png); margin-top: 4px;">CSS3</span>
      </div>
    `;
    const cleanBadCss = sanitizeAtsResumeHtml(withBadCss);
    record(
      !cleanBadCss.includes("url(") &&
        !cleanBadCss.includes("expression(") &&
        !cleanBadCss.includes("behavior") &&
        !cleanBadCss.includes("-moz-binding") &&
        (cleanBadCss.includes("color:#111827") || cleanBadCss.includes("color: #111827")) &&
        (cleanBadCss.includes("font-size:9pt") || cleanBadCss.includes("font-size: 9pt")) &&
        (cleanBadCss.includes("margin-top:4px") || cleanBadCss.includes("margin-top: 4px")),
      "6. Dangerous CSS constructs rejected while keeping safe declarations",
    );

    // 1.7 Legitimate resume links preserved
    const withGoodLinks = `
      <div class="contact-bar">
        <a href="mailto:jane@example.com">jane@example.com</a> |
        <a href="https://github.com/janedoe">github.com/janedoe</a> |
        <a href="http://linkedin.com/in/janedoe">linkedin.com/in/janedoe</a>
      </div>
    `;
    const cleanGoodLinks = sanitizeAtsResumeHtml(withGoodLinks);
    record(
      cleanGoodLinks.includes('href="mailto:jane@example.com"') &&
        cleanGoodLinks.includes('href="https://github.com/janedoe"') &&
        cleanGoodLinks.includes('href="http://linkedin.com/in/janedoe"'),
      "7. Legitimate resume links preserved (https, http, mailto)",
    );

    // 1.8 Required resume classes preserved
    const preparedA = prepareAtsResumeHtml(htmlA);
    record(
      preparedA.includes('class="header"') &&
        preparedA.includes('class="skills-grid"') &&
        preparedA.includes('class="project-item"') &&
        preparedA.includes('class="columns"') &&
        preparedA.includes('class="compact-list"') &&
        preparedA.includes('id="hirepilot-ats-styles"') &&
        preparedA.includes('class="density-normal"'),
      "8. Required resume classes and trusted stylesheet preserved",
    );

    // 1.9 Existing inline styles used in resume samples preserved
    record(
      preparedA.includes("font-size") &&
        preparedA.includes("8.8pt") &&
        preparedA.includes("#4b5563") &&
        preparedA.includes("margin-top") &&
        preparedA.includes("1px"),
      "9. Existing inline styles in resume samples preserved safely",
    );

    // 1.10 Both HTML fragments and full HTML documents handled cleanly
    const fullHtmlDoc = `<!DOCTYPE html>
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <title>LEAKED_HEAD_TITLE</title>
          <style>body { background: #ff0000 !important; }</style>
          <link rel="stylesheet" href="https://evil.example.com/bad.css" />
        </head>
        <body class="custom-resume" onload="alert(1)">
          <div class="header"><h1 class="name">PRIYA NAIR</h1></div>
          <section class="section"><p class="summary-text">Backend Engineer</p></section>
        </body>
      </html>`;
    const preparedFullDoc = prepareAtsResumeHtml(fullHtmlDoc);
    record(
      !preparedFullDoc.includes("LEAKED_HEAD_TITLE") &&
        !preparedFullDoc.includes("background: #ff0000") &&
        !preparedFullDoc.includes("onload") &&
        preparedFullDoc.includes('<body class="custom-resume density-comfortable">') &&
        preparedFullDoc.includes('id="hirepilot-ats-styles"') &&
        preparedFullDoc.includes("PRIYA NAIR"),
      "10. Full HTML documents and fragments handled cleanly without AI <style> or <title> leaks",
    );

    // 1.11 XMP non-text tag stripped consistently without leaking inner payload
    const withXmp = `<div class="header"><h1 class="name">NORMAL NAME</h1></div><xmp><script>alert(1)</script>LEAKED_XMP_TEXT</xmp>`;
    const cleanXmp = sanitizeAtsResumeHtml(withXmp);
    record(
      !cleanXmp.includes("<xmp") &&
        !cleanXmp.includes("LEAKED_XMP_TEXT") &&
        !cleanXmp.includes("<script") &&
        cleanXmp.includes("NORMAL NAME"),
      "10b. XMP tag and its inner content stripped cleanly while preserving resume text",
    );

    // 1.12 Oversized HTML rejected with controlled HTML_TOO_LARGE error
    const oversizedHtml = `<div class="header">${"A".repeat(MAX_RESUME_HTML_LENGTH + 1)}</div>`;
    let sizeGuardErr = null;
    try {
      prepareAtsResumeHtml(oversizedHtml);
    } catch (err) {
      sizeGuardErr = err;
    }
    let pdfSizeGuardErr = null;
    try {
      await generatePdfFromHtml(oversizedHtml);
    } catch (err) {
      pdfSizeGuardErr = err;
    }
    record(
      sizeGuardErr?.code === "HTML_TOO_LARGE" &&
        pdfSizeGuardErr?.message === "Failed to generate PDF document",
      "10c. Oversized HTML rejected cleanly with HTML_TOO_LARGE error",
    );

    // ── 2. Puppeteer Request Interception & Local Listener Tests ─────────────
    console.log("\n--- 2. Puppeteer Request Interception & Execution Tests ---");

    // Unit check on isAllowedPuppeteerRequest helper
    record(
      isAllowedPuppeteerRequest({ isNavigationRequest: () => true, url: () => "about:blank" }) === true &&
        isAllowedPuppeteerRequest({ isNavigationRequest: () => false, url: () => "http://127.0.0.1:3000/" }) === false &&
        isAllowedPuppeteerRequest({ isNavigationRequest: () => true, url: () => "http://169.254.169.254/latest/meta-data/" }) === false &&
        isAllowedPuppeteerRequest({ isNavigationRequest: () => true, url: () => "https://example.com/" }) === false &&
        isAllowedPuppeteerRequest({ isNavigationRequest: () => true, url: () => "file:///etc/passwd" }) === false &&
        isAllowedPuppeteerRequest({ isNavigationRequest: () => false, url: () => "ftp://example.com/a" }) === false,
      "11. Request interception predicate allows only about:blank and blocks HTTP/HTTPS/file/ftp",
    );

    // Start local test HTTP server to prove Puppeteer sends ZERO requests
    server = http.createServer((req, res) => {
      localHits.push(req.url);
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("SSRF_SECRET_RESPONSE");
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const localUrl = `http://127.0.0.1:${port}`;

    // 2.1 Test full generatePdfFromHtml pipeline with hostile payload
    const hostilePayload = `
      <!DOCTYPE html>
      <html>
        <head>
          <link rel="stylesheet" href="${localUrl}/leak.css" />
          <style>@import url("${localUrl}/import.css");</style>
        </head>
        <body onload="fetch('${localUrl}/onload')">
          <div class="header">
            <h1 class="name">SECURITY TEST CANDIDATE</h1>
            <div class="contact-bar"><a href="https://github.com/security-test">github.com/security-test</a></div>
          </div>
          <img src="${localUrl}/pixel.png" />
          <iframe src="${localUrl}/frame"></iframe>
          <iframe src="file:///etc/passwd"></iframe>
          <script>document.body.innerHTML = "JS_WAS_EXECUTED";</script>
          <div style="background: url('${localUrl}/inline-css')">Content</div>
        </body>
      </html>
    `;

    const hostilePdf = await generatePdfFromHtml(hostilePayload);
    const hostileText = (await new pdfParse.PDFParse(Uint8Array.from(hostilePdf)).getText())?.text || "";
    record(
      Buffer.isBuffer(hostilePdf) &&
        hostilePdf.subarray(0, 5).toString("utf-8") === "%PDF-" &&
        localHits.length === 0 &&
        !hostileText.includes("JS_WAS_EXECUTED") &&
        !hostileText.includes("SSRF_SECRET_RESPONSE") &&
        hostileText.includes("SECURITY TEST CANDIDATE"),
      "12. End-to-end generatePdfFromHtml blocks JS execution and sends 0 requests to local HTTP listener",
    );

    // 2.2 Direct Puppeteer layer test (bypassing HTML sanitizer) to verify Puppeteer itself blocks JS & network
    const browser = await puppeteer.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
    });
    try {
      const page = await browser.newPage();
      await page.setJavaScriptEnabled(false);
      await page.setRequestInterception(true);
      const blockedUrls = [];
      page.on("request", (req) => {
        if (isAllowedPuppeteerRequest(req)) {
          Promise.resolve(req.continue()).catch(() => {});
        } else {
          blockedUrls.push(req.url());
          Promise.resolve(req.abort("blockedbyclient")).catch(() => {});
        }
      });

      const rawUnsanitized = `
        <html><body>
          <p id="target">SAFE_CONTENT</p>
          <img src="${localUrl}/direct-img.png" />
          <iframe src="file:///etc/passwd"></iframe>
          <script>document.getElementById('target').textContent = 'DIRECT_JS_EXECUTED';</script>
        </body></html>
      `;
      await page.setContent(rawUnsanitized, { waitUntil: "domcontentloaded" });
      const rawPdf = await page.pdf({ format: "A4", printBackground: true });
      const rawText = (await new pdfParse.PDFParse(Uint8Array.from(rawPdf)).getText())?.text || "";
      await page.close();

      record(
        localHits.length === 0 &&
          blockedUrls.some((u) => u.includes(`${localUrl}/direct-img.png`)) &&
          !rawText.includes("DIRECT_JS_EXECUTED") &&
          rawText.includes("SAFE_CONTENT"),
        "13. Direct Puppeteer layer blocks external HTTP, file://, and JS execution even without HTML sanitizer",
      );
    } finally {
      await browser.close();
    }

    // ── 3. ATS Resume Layout & Density Regression Tests ──────────────────────
    console.log("\n--- 3. ATS Resume Layout & Density Regression Tests ---");

    // Comfortable density check
    const shortHtml = `
      <div class="header">
        <h1 class="name">RIYA VERMA</h1>
        <div class="role">Frontend Developer</div>
        <div class="contact-bar"><a href="mailto:riya@example.com">riya@example.com</a> | <a href="https://github.com/riya">github.com/riya</a></div>
      </div>
      <section class="section">
        <h2 class="section-title">SUMMARY</h2>
        <p class="summary-text">Frontend developer building React applications.</p>
      </section>
    `;
    record(
      detectResumeDensity(shortHtml) === "comfortable",
      "14. Comfortable density detection preserved",
    );
    const shortPdf = await generatePdfFromHtml(shortHtml);
    const shortParsed = new pdfParse.PDFParse(Uint8Array.from(shortPdf));
    const shortInfo = await shortParsed.getInfo();
    const shortText = (await shortParsed.getText())?.text || "";
    record(
      shortPdf.subarray(0, 5).toString("utf-8") === "%PDF-" &&
        shortInfo.total === 1 &&
        shortText.includes("RIYA VERMA"),
      "15. Comfortable density PDF renders valid 1-page %PDF- output",
    );

    // Normal density check (htmlA)
    record(
      detectResumeDensity(htmlA) === "normal",
      "16. Normal density detection preserved on htmlA",
    );
    const pdfA = await generatePdfFromHtml(htmlA);
    const parsedA = new pdfParse.PDFParse(Uint8Array.from(pdfA));
    const infoA = await parsedA.getInfo();
    const textA = (await parsedA.getText())?.text || "";
    record(
      pdfA.subarray(0, 5).toString("utf-8") === "%PDF-" &&
        infoA.total === 1 &&
        textA.includes("ARJUN SHARMA"),
      "17. Normal density PDF (htmlA) renders valid 1-page %PDF- output",
    );

    // Normal/Fresher (htmlB)
    const pdfB = await generatePdfFromHtml(htmlB);
    const parsedB = new pdfParse.PDFParse(Uint8Array.from(pdfB));
    const infoB = await parsedB.getInfo();
    const textB = (await parsedB.getText())?.text || "";
    const pdfBString = pdfB.toString("latin1");
    record(
      pdfB.subarray(0, 5).toString("utf-8") === "%PDF-" &&
        infoB.total === 1 &&
        textB.includes("PRIYA NAIR") &&
        pdfBString.includes("mailto:priya.nair@example.com") &&
        pdfBString.includes("https://github.com/priyanair"),
      "18. Fresher resume PDF (htmlB) renders valid 1-page %PDF- with preserved clickable links",
    );

    // Compact density check (htmlC)
    record(
      detectResumeDensity(htmlC) === "compact",
      "19. Compact density detection preserved on htmlC",
    );
    const pdfC = await generatePdfFromHtml(htmlC);
    const parsedC = new pdfParse.PDFParse(Uint8Array.from(pdfC));
    const infoC = await parsedC.getInfo();
    const textC = (await parsedC.getText())?.text || "";
    record(
      pdfC.subarray(0, 5).toString("utf-8") === "%PDF-" &&
        infoC.total >= 1 &&
        infoC.total <= 2 &&
        textC.includes("VIKRAMADITYA SEN"),
      "20. Compact density PDF (htmlC) renders valid 1-2 page %PDF- output",
    );

    // Verify A4 page dimensions (~595 x 842 pt) in PDF raw structure
    const pdfAString = pdfA.toString("latin1");
    const hasA4MediaBox = /\/MediaBox\s*\[\s*0\s+0\s+595(?:\.\d+)?\s+841(?:\.\d+)?\s*\]/.test(
      pdfAString,
    );
    record(hasA4MediaBox, "21. PDF page dimensions remain A4 (595x842 pt)");

    // ── 4. Puppeteer Timeouts, Force-Termination & PDF Validation (Mocked) ───
    console.log("\n--- 4. Puppeteer Reliability, Timeouts & Force-Kill Tests ---");

    function createMockChildProcess({ ignoreSigterm = false } = {}) {
      const proc = new EventEmitter();
      proc.killed = false;
      proc.exitCode = null;
      proc.signalCode = null;
      proc.signalsReceived = [];
      proc.kill = (sig = "SIGTERM") => {
        proc.signalsReceived.push(sig);
        // Mirror Node ChildProcess: proc.killed becomes true immediately even if process ignores SIGTERM
        proc.killed = true;
        if (sig === "SIGTERM" && ignoreSigterm) {
          return true;
        }
        proc.signalCode = sig;
        setImmediate(() => proc.emit("exit", null, sig));
        return true;
      };
      return proc;
    }

    function createMockBrowserAndPage({
      ignoreSigterm = false,
      newPageImpl,
      setContentImpl,
      pdfImpl,
      pageCloseImpl,
      browserCloseImpl,
    } = {}) {
      const proc = createMockChildProcess({ ignoreSigterm });
      let pageClosed = false;
      let browserCloseCalls = 0;
      let pageCloseCalls = 0;

      const page = {
        isClosed: () => pageClosed,
        setJavaScriptEnabled: async () => {},
        setRequestInterception: async () => {},
        on: () => {},
        setContent: setContentImpl || (async () => {}),
        pdf:
          pdfImpl ||
          (async () => Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(1500, 65)])),
        close: async (opts) => {
          pageCloseCalls++;
          if (pageCloseImpl) {
            return await pageCloseImpl(opts);
          }
          pageClosed = true;
        },
      };

      const browser = {
        process: () => proc,
        newPage: newPageImpl || (async () => page),
        close: async () => {
          browserCloseCalls++;
          if (browserCloseImpl) {
            return await browserCloseImpl();
          }
          if (proc.exitCode === null && proc.signalCode === null) {
            proc.exitCode = 0;
            setImmediate(() => proc.emit("exit", 0, null));
          }
        },
        _stats: () => ({ browserCloseCalls, pageCloseCalls, proc, page }),
      };

      return { browser, page, proc };
    }

    const minimalHtml = `<div class="header"><h1 class="name">TEST USER</h1></div>`;

    // 4.1 Timeout defaults & bounded env parsing (protocolTimeout distinct from overallTimeoutMs)
    record(
      DEFAULT_PUPPETEER_TIMEOUTS.launchTimeoutMs === 15000 &&
        DEFAULT_PUPPETEER_TIMEOUTS.pageCreateTimeoutMs === 10000 &&
        DEFAULT_PUPPETEER_TIMEOUTS.htmlLoadTimeoutMs === 15000 &&
        DEFAULT_PUPPETEER_TIMEOUTS.pdfRenderTimeoutMs === 20000 &&
        DEFAULT_PUPPETEER_TIMEOUTS.overallTimeoutMs === 45000 &&
        DEFAULT_PUPPETEER_TIMEOUTS.protocolTimeoutMs === 30000 &&
        DEFAULT_PUPPETEER_TIMEOUTS.cleanupTimeoutMs === 5000 &&
        parseBoundedTimeoutEnv("PDF_TOTAL_TIMEOUT_MS", "abc", 45000, { min: 2000, max: 120000 }) === 45000 &&
        parseBoundedTimeoutEnv("PDF_TOTAL_TIMEOUT_MS", "500", 45000, { min: 2000, max: 120000 }) === 45000 &&
        parseBoundedTimeoutEnv("PDF_TOTAL_TIMEOUT_MS", "60000", 45000, { min: 2000, max: 120000 }) === 60000,
      "22. Default Puppeteer timeouts, distinct protocolTimeout, and env validation verified",
    );

    // 4.2 Browser launch timeout + signal abort + late browser resolution cleanup
    resetPuppeteerTestingHooks();
    configurePuppeteerTimeoutsForTesting({
      launchTimeoutMs: 40,
      pageCreateTimeoutMs: 200,
      htmlLoadTimeoutMs: 200,
      pdfRenderTimeoutMs: 200,
      overallTimeoutMs: 1000,
      cleanupTimeoutMs: 120,
    });
    let launchSignalAborted = false;
    const lateLaunchMock = createMockBrowserAndPage({
      ignoreSigterm: true,
      browserCloseImpl: () => new Promise(() => {}),
    });
    setPuppeteerLauncherForTesting((opts) => {
      opts.signal?.addEventListener("abort", () => {
        launchSignalAborted = true;
      });
      return new Promise((resolve) => {
        // Resolve after timeout to verify late resolution is NOT abandoned
        setTimeout(() => resolve(lateLaunchMock.browser), 80);
      });
    });

    let launchTimeoutErr = null;
    try {
      await generatePdfFromHtml(minimalHtml);
    } catch (err) {
      launchTimeoutErr = err;
    }
    await new Promise((r) => setTimeout(r, 220));
    record(
      launchTimeoutErr?.code === "PDF_STAGE_TIMEOUT" &&
        launchTimeoutErr?.stage === "launch" &&
        launchSignalAborted === true &&
        lateLaunchMock.proc.signalsReceived.includes("SIGTERM") &&
        lateLaunchMock.proc.signalsReceived.includes("SIGKILL") &&
        lateLaunchMock.proc.signalCode === "SIGKILL",
      "23. Browser launch timeout aborts signal and terminates late-resolved Chromium process",
    );

    // 4.3 Page creation timeout + late page resolution + browser cleanup
    resetPuppeteerTestingHooks();
    configurePuppeteerTimeoutsForTesting({
      launchTimeoutMs: 200,
      pageCreateTimeoutMs: 40,
      htmlLoadTimeoutMs: 200,
      pdfRenderTimeoutMs: 200,
      overallTimeoutMs: 1000,
      cleanupTimeoutMs: 150,
    });
    let latePageClosed = false;
    const pageTimeoutMock = createMockBrowserAndPage({
      newPageImpl: () =>
        new Promise((resolve) => {
          setTimeout(
            () =>
              resolve({
                isClosed: () => latePageClosed,
                close: async () => {
                  latePageClosed = true;
                },
              }),
            80,
          );
        }),
    });
    setPuppeteerLauncherForTesting(async () => pageTimeoutMock.browser);
    let newPageTimeoutErr = null;
    try {
      await generatePdfFromHtml(minimalHtml);
    } catch (err) {
      newPageTimeoutErr = err;
    }
    await new Promise((r) => setTimeout(r, 120));
    record(
      newPageTimeoutErr?.code === "PDF_STAGE_TIMEOUT" &&
        newPageTimeoutErr?.stage === "newPage" &&
        pageTimeoutMock.browser._stats().browserCloseCalls === 1 &&
        latePageClosed === true,
      "24. Page creation timeout cleans up browser and closes late-resolved page",
    );

    // 4.4 HTML loading timeout cancels setContent AbortSignal
    resetPuppeteerTestingHooks();
    configurePuppeteerTimeoutsForTesting({
      launchTimeoutMs: 200,
      pageCreateTimeoutMs: 200,
      htmlLoadTimeoutMs: 40,
      pdfRenderTimeoutMs: 200,
      overallTimeoutMs: 1000,
      cleanupTimeoutMs: 150,
    });
    let setContentSignalAborted = false;
    const htmlTimeoutMock = createMockBrowserAndPage({
      setContentImpl: (_html, opts) =>
        new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => {
            setContentSignalAborted = true;
            reject(opts.signal.reason || new Error("Aborted"));
          });
        }),
    });
    setPuppeteerLauncherForTesting(async () => htmlTimeoutMock.browser);
    let htmlTimeoutErr = null;
    try {
      await generatePdfFromHtml(minimalHtml);
    } catch (err) {
      htmlTimeoutErr = err;
    }
    record(
      htmlTimeoutErr?.code === "PDF_STAGE_TIMEOUT" &&
        htmlTimeoutErr?.stage === "setContent" &&
        setContentSignalAborted === true &&
        htmlTimeoutMock.browser._stats().browserCloseCalls === 1,
      "25. HTML loading timeout aborts setContent signal and closes browser",
    );

    // 4.5 PDF rendering timeout + stuck close() -> single cleanup deadline -> SIGTERM -> SIGKILL
    resetPuppeteerTestingHooks();
    configurePuppeteerTimeoutsForTesting({
      launchTimeoutMs: 200,
      pageCreateTimeoutMs: 200,
      htmlLoadTimeoutMs: 200,
      pdfRenderTimeoutMs: 40,
      overallTimeoutMs: 1000,
      cleanupTimeoutMs: 140,
    });
    const pdfTimeoutMock = createMockBrowserAndPage({
      ignoreSigterm: true,
      pdfImpl: () => new Promise(() => {}),
      pageCloseImpl: () => new Promise(() => {}),
      browserCloseImpl: () => new Promise(() => {}),
    });
    setPuppeteerLauncherForTesting(async () => pdfTimeoutMock.browser);
    const cleanupStartMs = Date.now();
    let pdfTimeoutErr = null;
    try {
      await generatePdfFromHtml(minimalHtml);
    } catch (err) {
      pdfTimeoutErr = err;
    }
    const elapsedWithCleanupMs = Date.now() - cleanupStartMs;
    record(
      pdfTimeoutErr?.code === "PDF_STAGE_TIMEOUT" &&
        pdfTimeoutErr?.stage === "pdf" &&
        pdfTimeoutMock.proc.signalsReceived[0] === "SIGTERM" &&
        pdfTimeoutMock.proc.signalsReceived[1] === "SIGKILL" &&
        pdfTimeoutMock.proc.signalCode === "SIGKILL" &&
        elapsedWithCleanupMs < 600,
      "26. PDF render timeout escalates from SIGTERM to SIGKILL within single cleanup deadline",
    );

    // 4.6 Overall generation timeout across combined slow stages (no single stage exceeded)
    resetPuppeteerTestingHooks();
    configurePuppeteerTimeoutsForTesting({
      launchTimeoutMs: 200,
      pageCreateTimeoutMs: 200,
      htmlLoadTimeoutMs: 200,
      pdfRenderTimeoutMs: 200,
      overallTimeoutMs: 110,
      cleanupTimeoutMs: 150,
    });
    const overallTimeoutMock = createMockBrowserAndPage({
      newPageImpl: () =>
        new Promise((resolve) => setTimeout(() => resolve(overallTimeoutMock.page), 45)),
      setContentImpl: () => new Promise((resolve) => setTimeout(resolve, 45)),
      pdfImpl: () =>
        new Promise((resolve) =>
          setTimeout(
            () => resolve(Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(1500, 65)])),
            60,
          ),
        ),
    });
    setPuppeteerLauncherForTesting(
      () => new Promise((resolve) => setTimeout(() => resolve(overallTimeoutMock.browser), 30)),
    );
    let overallTimeoutErr = null;
    try {
      await generatePdfFromHtml(minimalHtml);
    } catch (err) {
      overallTimeoutErr = err;
    }
    record(
      overallTimeoutErr?.code === "PDF_OVERALL_TIMEOUT" &&
        overallTimeoutErr?.stage === "overall" &&
        overallTimeoutMock.browser._stats().browserCloseCalls === 1,
      "27. Overall generation timeout triggers cleanly when cumulative stages exceed total budget",
    );

    // 4.7 Browser launch failure & Page creation failure (partial initialization safety)
    resetPuppeteerTestingHooks();
    configurePuppeteerTimeoutsForTesting({ overallTimeoutMs: 1000, cleanupTimeoutMs: 150 });
    setPuppeteerLauncherForTesting(async () => {
      throw new Error("Simulated Chromium binary missing");
    });
    let launchFailErr = null;
    try {
      await generatePdfFromHtml(minimalHtml);
    } catch (err) {
      launchFailErr = err;
    }

    const partialInitMock = createMockBrowserAndPage({
      newPageImpl: async () => {
        throw new Error("Simulated Target.createTarget failure");
      },
    });
    setPuppeteerLauncherForTesting(async () => partialInitMock.browser);
    let newPageFailErr = null;
    try {
      await generatePdfFromHtml(minimalHtml);
    } catch (err) {
      newPageFailErr = err;
    }
    record(
      launchFailErr?.cause?.message?.includes("Chromium binary missing") &&
        newPageFailErr?.cause?.message?.includes("Target.createTarget failure") &&
        partialInitMock.browser._stats().pageCloseCalls === 0 &&
        partialInitMock.browser._stats().browserCloseCalls === 1,
      "28. Partial initialization failures handle missing browser/page safely without masking error",
    );

    // 4.8 Cleanup failure preserves original generation error
    const cleanupFailMock = createMockBrowserAndPage({
      pdfImpl: async () => {
        throw new Error("Original PDF printToPDF failure");
      },
      pageCloseImpl: async () => {
        throw new Error("Secondary page.close failure");
      },
      browserCloseImpl: async () => {
        throw new Error("Secondary browser.close failure");
      },
    });
    setPuppeteerLauncherForTesting(async () => cleanupFailMock.browser);
    let preservedErr = null;
    try {
      await generatePdfFromHtml(minimalHtml);
    } catch (err) {
      preservedErr = err;
    }
    record(
      preservedErr?.message === "Failed to generate PDF document" &&
        preservedErr?.cause?.message === "Original PDF printToPDF failure" &&
        cleanupFailMock.proc.signalsReceived.includes("SIGTERM"),
      "29. Cleanup failures do not mask original generation error and still terminate process",
    );

    // 4.9 Valid vs invalid PDF signature & size validation inside generatePdfFromHtml
    const validMock = createMockBrowserAndPage({
      pdfImpl: async () => Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(1500, 65)]),
    });
    setPuppeteerLauncherForTesting(async () => validMock.browser);
    const validMockPdf = await generatePdfFromHtml(minimalHtml);

    const badSigMock = createMockBrowserAndPage({
      pdfImpl: async () => Buffer.alloc(1500, 65),
    });
    setPuppeteerLauncherForTesting(async () => badSigMock.browser);
    let badSigErr = null;
    try {
      await generatePdfFromHtml(minimalHtml);
    } catch (err) {
      badSigErr = err;
    }

    const tooSmallMock = createMockBrowserAndPage({
      pdfImpl: async () => Buffer.from("%PDF-1.4 tiny"),
    });
    setPuppeteerLauncherForTesting(async () => tooSmallMock.browser);
    let tooSmallErr = null;
    try {
      await generatePdfFromHtml(minimalHtml);
    } catch (err) {
      tooSmallErr = err;
    }
    record(
      isValidPdfBuffer(validMockPdf) &&
        badSigErr?.code === "PDF_INVALID_SIGNATURE" &&
        tooSmallErr?.code === "PDF_INVALID_OUTPUT",
      "30. PDF validation accepts valid %PDF- buffer and rejects bad signature or undersized output",
    );

    // 4.10 External AbortSignal cancels Puppeteer rendering and reuses bounded cleanup
    resetPuppeteerTestingHooks();
    configurePuppeteerTimeoutsForTesting({
      launchTimeoutMs: 500,
      pageCreateTimeoutMs: 500,
      htmlLoadTimeoutMs: 500,
      pdfRenderTimeoutMs: 500,
      overallTimeoutMs: 2000,
      cleanupTimeoutMs: 140,
    });
    const externalAbortController = new AbortController();
    const externalAbortMock = createMockBrowserAndPage({
      ignoreSigterm: true,
      pdfImpl: () => new Promise(() => {}),
      pageCloseImpl: () => new Promise(() => {}),
      browserCloseImpl: () => new Promise(() => {}),
    });
    setPuppeteerLauncherForTesting(async () => externalAbortMock.browser);
    setTimeout(() => {
      externalAbortController.abort(new Error("Server shutdown abort"));
    }, 30);

    let externalAbortErr = null;
    try {
      await generatePdfFromHtml(minimalHtml, { signal: externalAbortController.signal });
    } catch (err) {
      externalAbortErr = err;
    }
    record(
      externalAbortErr?.code === "PDF_ABORTED" &&
        externalAbortMock.proc.signalsReceived[0] === "SIGTERM" &&
        externalAbortMock.proc.signalsReceived[1] === "SIGKILL" &&
        externalAbortMock.proc.signalCode === "SIGKILL",
      "31. External AbortSignal aborts active Puppeteer rendering and reuses bounded Step B cleanup",
    );

    // 4.11 External AbortSignal during Gemini synthesis prevents Puppeteer launch
    resetPuppeteerTestingHooks();
    let launchCalledAfterGeminiAbort = false;
    setPuppeteerLauncherForTesting(async () => {
      launchCalledAfterGeminiAbort = true;
      return validMock.browser;
    });
    setAiClientForTesting({
      models: {
        generateContent: () =>
          new Promise((resolve) => {
            setTimeout(() => {
              resolve({ text: JSON.stringify({ html: minimalHtml }) });
            }, 80);
          }),
      },
    });
    const geminiAbortController = new AbortController();
    setTimeout(() => {
      geminiAbortController.abort(new Error("Shutdown during Gemini synthesis"));
    }, 25);

    let geminiAbortErr = null;
    try {
      await generateResumePdf({
        resume: "Candidate resume",
        jobDescription: "Role JD",
        selfDescription: "Summary",
        title: "Engineer",
        signal: geminiAbortController.signal,
      });
    } catch (err) {
      geminiAbortErr = err;
    }
    await new Promise((r) => setTimeout(r, 80));
    setAiClientForTesting(null);
    record(
      geminiAbortErr?.code === "PDF_ABORTED" && launchCalledAfterGeminiAbort === false,
      "32. External AbortSignal during Gemini synthesis cancels job and prevents Puppeteer launch",
    );

  } catch (err) {
    console.error("Unexpected test error:", err);
    record(false, "Global Test Execution", err.message);
  } finally {
    setAiClientForTesting(null);
    resetPuppeteerTestingHooks();
    if (server) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }

    const passed = results.filter((r) => r.status === "PASS").length;
    const failed = results.filter((r) => r.status === "FAIL").length;
    console.log("\n=================================================================");
    console.log(`SUMMARY: TOTAL=${results.length} | PASSED=${passed} | FAILED=${failed}`);
    console.log("=================================================================");
    process.exitCode = failed > 0 ? 1 : 0;
  }
}

runSecurityTests();
