const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });

const fs = require("fs");
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const rateLimit = require("express-rate-limit");

require("./models/Product");

const menswearProducts = require("./data/menswearProducts");
const { confirmExpiredPendingOrders } = require("./services/orderLifecycle");

const app = express();

/* =========================================================
   VERCEL / REVERSE PROXY CONFIGURATION
   ========================================================= */

// Vercel works behind a reverse proxy.
// This allows Express/rate-limit to correctly read
// X-Forwarded-For / Forwarded headers.
app.set("trust proxy", 1);


/* =========================================================
   PATHS
   ========================================================= */

const uploadsPath = path.join(__dirname, "uploads");

if (!fs.existsSync(uploadsPath)) {
    fs.mkdirSync(uploadsPath, { recursive: true });
}

const frontendDir = path.join(__dirname, "..", "frontend");
const adminDir = path.join(__dirname, "..", "admin");


/* =========================================================
   CORS & BODY PARSER
   ========================================================= */

app.use(cors());

app.use(express.json());

app.use(express.urlencoded({
    extended: true
}));


/* =========================================================
   STATIC FILES
   ========================================================= */

app.use(
    "/uploads",
    express.static(uploadsPath)
);

app.use(
    "/admin",
    express.static(adminDir)
);

app.use(
    express.static(frontendDir)
);


/* =========================================================
   AUTH RATE LIMITER
   ========================================================= */

const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,

    max: 100,

    message: {
        msg: "Too many authentication attempts, please try again later"
    },

    standardHeaders: true,

    legacyHeaders: false
});


/* =========================================================
   MONGODB CONNECTION
   ========================================================= */

const MONGO_URI =
    process.env.MONGO_URI ||
    (
        process.env.VERCEL
            ? ""
            : "mongodb://127.0.0.1:27017/pathaan_collection"
    );

let databaseConnection = null;

if (!MONGO_URI) {

    console.error(
        "MONGO_URI is required to use the database on Vercel."
    );

} else {

    /*
     * Keep the MongoDB connection promise outside the request
     * handlers so warm Vercel instances can reuse it.
     */
    databaseConnection = mongoose.connect(MONGO_URI, {

        // Don't wait too long if MongoDB is unavailable.
        serverSelectionTimeoutMS: 5000,

        // Connection establishment timeout.
        connectTimeoutMS: 5000,

        // Connection pool settings.
        maxPoolSize: 10,

        // Don't keep unnecessary idle connections.
        minPoolSize: 0,

        maxIdleTimeMS: 30000

    })
        .then(async () => {

            console.log(
                "MongoDB Connected Successfully 🔥"
            );

            /*
             * Seed/check products AFTER the database connection
             * is established.
             *
             * This is intentionally handled separately from
             * the main connection promise so API requests don't
             * unnecessarily wait for catalog initialization.
             */
            /*
             * The production catalog is already stored in MongoDB.
             * Do not run the seed/check query on every Vercel cold start.
             * Set SEED_MENSWEAR_CATALOG=true in Vercel only if you
             * intentionally want to seed the catalog again.
             */
            if (
                !process.env.VERCEL ||
                process.env.SEED_MENSWEAR_CATALOG === "true"
            ) {
                seedMenswearCatalog();
            }

            /*
             * Local development only.
             * Vercel/serverless should not run a permanent timer.
             */
            if (!process.env.VERCEL) {
                startOrderConfirmationScheduler();
            }

        })
        .catch(err => {

            console.error(
                "MongoDB connection failed:",
                err.message
            );

            if (!process.env.VERCEL) {

                console.error(
                    "Using local JSON storage fallback."
                );

                startOrderConfirmationScheduler();

                return false;
            }

            throw err;
        });

    /*
     * Prevent unhandled rejection warnings.
     * API middleware still waits for the original promise.
     */
    databaseConnection.catch(() => {});
}


/* =========================================================
   MENSWEAR CATALOG SEEDING
   ========================================================= */

async function seedMenswearCatalog() {

    try {

        const ProductModel = mongoose.model("Product");

        if (
            !Array.isArray(menswearProducts) ||
            menswearProducts.length === 0
        ) {

            console.log(
                "Menswear catalog contains no products to seed."
            );

            return;
        }

        const productIds = menswearProducts
            .map(product => product._id)
            .filter(Boolean);

        if (productIds.length === 0) {

            console.log(
                "Menswear catalog has no valid product IDs."
            );

            return;
        }

        const existingProducts =
            await ProductModel
                .find({
                    _id: {
                        $in: productIds
                    }
                })
                .select("_id")
                .lean();

        const existingProductIds =
            new Set(
                existingProducts.map(
                    product => String(product._id)
                )
            );

        const missingProducts =
            menswearProducts.filter(
                product =>
                    !existingProductIds.has(
                        String(product._id)
                    )
            );

        if (missingProducts.length > 0) {

            await ProductModel.insertMany(
                missingProducts,
                {
                    ordered: false
                }
            );
        }

        console.log(
            `Menswear catalog ready (${missingProducts.length} products added).`
        );

    } catch (err) {

        console.error(
            "Could not seed the menswear catalog into MongoDB:",
            err
        );
    }
}


/* =========================================================
   ORDER CONFIRMATION SCHEDULER
   ========================================================= */

function startOrderConfirmationScheduler() {

    const confirmExpiredOrders = () => {

        confirmExpiredPendingOrders()
            .catch(err => {

                console.error(
                    "Automatic order confirmation failed:",
                    err
                );

            });
    };

    // Run once immediately.
    confirmExpiredOrders();

    // Then every 30 seconds.
    const timer = setInterval(
        confirmExpiredOrders,
        30 * 1000
    );

    // Don't keep Node process alive only because of this timer.
    timer.unref();
}


/* =========================================================
   DATABASE CHECK MIDDLEWARE FOR API
   ========================================================= */

app.use("/api", async (req, res, next) => {

    /*
     * Health endpoint should work even if MongoDB is unavailable,
     * so monitoring can still see the service status.
     */
    if (
        !process.env.VERCEL ||
        req.path === "/health"
    ) {
        return next();
    }

    /*
     * MongoDB URI missing.
     */
    if (
        !MONGO_URI ||
        !databaseConnection
    ) {

        return res.status(503).json({
            msg: "Database is not configured. Set MONGO_URI in Vercel."
        });
    }

    try {

        /*
         * Wait for the shared MongoDB connection.
         */
        await databaseConnection;

        /*
         * readyState:
         *
         * 0 = disconnected
         * 1 = connected
         * 2 = connecting
         * 3 = disconnecting
         */

        if (
            mongoose.connection.readyState !== 1
        ) {

            return res.status(503).json({
                msg: "Database is not connected. Check the Vercel function logs."
            });
        }

        next();

    } catch (err) {

        console.error(
            "Database middleware error:",
            err.message
        );

        return res.status(503).json({
            msg: "Database connection failed. Check MONGO_URI and MongoDB Atlas network access."
        });
    }
});


/* =========================================================
   API ROUTES
   ========================================================= */

app.use(
    "/api/auth",
    authLimiter,
    require("./routes/auth")
);

app.use(
    "/api/products",
    require("./routes/products")
);

app.use(
    "/api/orders",
    require("./routes/orders")
);

app.use(
    "/api/cart",
    require("./routes/cart")
);

app.use(
    "/api/wishlist",
    require("./routes/wishlist")
);

app.use(
    "/api/profile",
    require("./routes/profile")
);

app.use(
    "/api/store-settings",
    require("./routes/storeSettings")
);


/* =========================================================
   HEALTH CHECK
   ========================================================= */

app.get("/api/health", (req, res) => {

    res.json({

        status: "online",

        service: "Pathaan Collection API",

        database:
            mongoose.connection.readyState === 1
                ? "mongodb"
                : process.env.VERCEL
                    ? "unavailable"
                    : "local_storage",

        timestamp: new Date()

    });
});


/* =========================================================
   CRON - CONFIRM EXPIRED ORDERS
   ========================================================= */

app.get(
    "/api/cron/confirm-expired-orders",
    async (req, res) => {

        const cronSecret =
            process.env.CRON_SECRET;

        if (!cronSecret) {

            return res.status(503).json({
                msg: "Order confirmation cron is not configured"
            });
        }

        if (
            req.get("authorization") !==
            `Bearer ${cronSecret}`
        ) {

            return res.status(401).json({
                msg: "Unauthorized"
            });
        }

        if (
            mongoose.connection.readyState !== 1
        ) {

            return res.status(503).json({
                msg: "Database is not connected"
            });
        }

        try {

            const confirmedCount =
                await confirmExpiredPendingOrders();

            return res.json({
                confirmedCount
            });

        } catch (err) {

            console.error(
                "Scheduled order confirmation failed:",
                err
            );

            return res.status(500).json({
                msg: "Scheduled order confirmation failed"
            });
        }
    }
);


/* =========================================================
   FRONTEND PAGE ROUTES
   ========================================================= */

app.get(
    "/",
    (req, res) =>
        res.sendFile(
            path.join(frontendDir, "shop.html")
        )
);

app.get(
    "/shop",
    (req, res) =>
        res.sendFile(
            path.join(frontendDir, "shop.html")
        )
);

app.get(
    "/intro",
    (req, res) =>
        res.sendFile(
            path.join(frontendDir, "index.html")
        )
);

app.get(
    "/cart",
    (req, res) =>
        res.sendFile(
            path.join(frontendDir, "cart.html")
        )
);

app.get(
    "/checkout",
    (req, res) =>
        res.sendFile(
            path.join(frontendDir, "contact.html")
        )
);

app.get(
    "/contact",
    (req, res) =>
        res.sendFile(
            path.join(frontendDir, "contact.html")
        )
);

app.get(
    "/payment",
    (req, res) =>
        res.sendFile(
            path.join(frontendDir, "payment.html")
        )
);

app.get(
    "/orders",
    (req, res) =>
        res.sendFile(
            path.join(frontendDir, "orders.html")
        )
);

app.get(
    "/my-orders",
    (req, res) =>
        res.sendFile(
            path.join(frontendDir, "my-orders.html")
        )
);

app.get(
    "/profile",
    (req, res) =>
        res.sendFile(
            path.join(frontendDir, "profile.html")
        )
);

app.get(
    "/settings",
    (req, res) =>
        res.sendFile(
            path.join(frontendDir, "settings.html")
        )
);

app.get(
    "/dashboard",
    (req, res) =>
        res.sendFile(
            path.join(frontendDir, "dashboard.html")
        )
);

app.get(
    "/login",
    (req, res) =>
        res.sendFile(
            path.join(frontendDir, "login.html")
        )
);

app.get(
    "/register",
    (req, res) =>
        res.sendFile(
            path.join(frontendDir, "register.html")
        )
);

app.get(
    "/admin",
    (req, res) =>
        res.sendFile(
            path.join(adminDir, "index.html")
        )
);

app.get(
    "/admin.html",
    (req, res) =>
        res.sendFile(
            path.join(adminDir, "index.html")
        )
);

app.get(
    "/product-details",
    (req, res) =>
        res.sendFile(
            path.join(
                frontendDir,
                "product-details.html"
            )
        )
);

app.get(
    "/about",
    (req, res) =>
        res.sendFile(
            path.join(frontendDir, "about.html")
        )
);

app.get(
    "/faq",
    (req, res) =>
        res.sendFile(
            path.join(frontendDir, "faq.html")
        )
);

app.get(
    "/policy",
    (req, res) =>
        res.sendFile(
            path.join(frontendDir, "policy.html")
        )
);

app.get(
    "/terms",
    (req, res) =>
        res.sendFile(
            path.join(frontendDir, "terms.html")
        )
);


/* =========================================================
   404 HANDLER
   ========================================================= */

app.use((req, res, next) => {

    if (req.accepts("html")) {

        return res
            .status(404)
            .sendFile(
                path.join(
                    frontendDir,
                    "shop.html"
                )
            );
    }

    return res.status(404).json({
        msg: "Endpoint not found"
    });
});


/* =========================================================
   LOCAL SERVER
   ========================================================= */

if (!process.env.VERCEL) {

    const PORT =
        process.env.PORT || 5000;

    app.listen(
        PORT,
        () => {

            console.log(
                `🚀 Pathaan Collection server running on http://localhost:${PORT}`
            );

        }
    );
}


/* =========================================================
   EXPORT FOR VERCEL
   ========================================================= */

module.exports = app;