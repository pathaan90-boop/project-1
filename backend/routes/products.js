const express = require("express");
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const router = express.Router();

const auth = require("../middleware/auth");
const admin = require("../middleware/admin");
const Product = require("../models/Product");
const { products: upload } = require("../middleware/upload");
const productCategories = require("../data/productCategories");
const {
    uploadProductImages,
    deleteCloudinaryAssets,
    deleteCloudinaryImages
} = require("../services/cloudinary");

/*
 * The catalog is small (about 80 products), so keeping a short-lived
 * in-memory copy makes category/search/product pages much faster on
 * warm Vercel instances and avoids repeated MongoDB reads.
 */
const CATALOG_CACHE_TTL = 60 * 1000;
let catalogCache = null;
let catalogCacheAt = 0;

function invalidateCatalogCache() {
    catalogCache = null;
    catalogCacheAt = 0;
}

async function getCatalog(force = false) {
    const now = Date.now();

    if (
        !force &&
        Array.isArray(catalogCache) &&
        now - catalogCacheAt < CATALOG_CACHE_TTL
    ) {
        return catalogCache;
    }

    const products = await Product.find({})
        .select(
            "_id id name price originalPrice images description category stock inStock sizes colors rating reviewsCount featured createdAt"
        )
        .lean();

    catalogCache = products;
    catalogCacheAt = now;

    return catalogCache;
}

function setPublicCache(res, seconds = 30) {
    res.set(
        "Cache-Control",
        `public, s-maxage=${seconds}, stale-while-revalidate=120`
    );
}

function parseList(value) {
    if (Array.isArray(value)) {
        return value
            .map(item => String(item).trim())
            .filter(Boolean);
    }

    if (typeof value === "string") {
        return value
            .split(",")
            .map(item => item.trim())
            .filter(Boolean);
    }

    return [];
}

function parseRating(value, defaultValue = 4.8) {
    if (value === undefined) return defaultValue;

    if (
        (typeof value !== "string" && typeof value !== "number") ||
        String(value).trim() === ""
    ) {
        return NaN;
    }

    return Number(value);
}

function sortProducts(products, sort) {
    const result = [...products];

    if (sort === "price_asc") {
        result.sort((a, b) => Number(a.price || 0) - Number(b.price || 0));
    } else if (sort === "price_desc") {
        result.sort((a, b) => Number(b.price || 0) - Number(a.price || 0));
    } else if (sort === "name_asc") {
        result.sort((a, b) =>
            String(a.name || "").localeCompare(String(b.name || ""))
        );
    } else if (sort === "featured") {
        result.sort((a, b) => {
            const featuredDiff =
                Number(Boolean(b.featured)) - Number(Boolean(a.featured));

            if (featuredDiff !== 0) return featuredDiff;

            return (
                new Date(b.createdAt || 0).getTime() -
                new Date(a.createdAt || 0).getTime()
            );
        });
    } else {
        result.sort(
            (a, b) =>
                new Date(b.createdAt || 0).getTime() -
                new Date(a.createdAt || 0).getTime()
        );
    }

    return result;
}


/* =========================================================
   1. GET PRODUCTS
   ========================================================= */

router.get("/", async (req, res) => {
    try {
        const {
            category,
            search,
            sort = "featured",
            minPrice,
            maxPrice,
            inStock,
            featured,
            limit,
            exclude
        } = req.query;

        let products = await getCatalog();

        const categoryValue = String(category || "").trim().toLowerCase();
        const searchValue = String(search || "").trim().toLowerCase();

        const excludedIds = new Set(
            String(exclude || "")
                .split(",")
                .map(value => value.trim())
                .filter(Boolean)
        );

        if (categoryValue && categoryValue !== "all") {
            products = products.filter(
                product =>
                    String(product.category || "").toLowerCase() ===
                    categoryValue
            );
        }

        if (searchValue) {
            products = products.filter(product => {
                const name = String(product.name || "").toLowerCase();
                const description = String(
                    product.description || ""
                ).toLowerCase();
                const productCategory = String(
                    product.category || ""
                ).toLowerCase();

                return (
                    name.includes(searchValue) ||
                    description.includes(searchValue) ||
                    productCategory.includes(searchValue)
                );
            });
        }

        if (minPrice !== undefined && minPrice !== "") {
            const value = Number(minPrice);

            if (Number.isFinite(value)) {
                products = products.filter(
                    product => Number(product.price || 0) >= value
                );
            }
        }

        if (maxPrice !== undefined && maxPrice !== "") {
            const value = Number(maxPrice);

            if (Number.isFinite(value)) {
                products = products.filter(
                    product => Number(product.price || 0) <= value
                );
            }
        }

        if (inStock === "true") {
            products = products.filter(
                product =>
                    Number(product.stock || 0) > 0 ||
                    product.inStock === true
            );
        }

        if (featured === "true") {
            products = products.filter(
                product => product.featured === true
            );
        }

        if (excludedIds.size > 0) {
            products = products.filter(
                product => !excludedIds.has(String(product._id))
            );
        }

        products = sortProducts(products, sort);

        const requestedLimit = Number(limit);

        if (Number.isFinite(requestedLimit) && requestedLimit > 0) {
            products = products.slice(0, Math.min(requestedLimit, 100));
        } else {
            // Keep normal catalog responses bounded.
            products = products.slice(0, 100);
        }

        setPublicCache(res, 30);

        return res.json(products);

    } catch (err) {
        console.error("Get Products Error:", err);
        return res.status(500).json({
            msg: "Server error fetching products"
        });
    }
});


/* =========================================================
   2. GET CATEGORIES
   ========================================================= */

router.get("/categories", async (req, res) => {
    try {
        const products = await getCatalog();

        const existingCategories = new Set(
            products.map(product =>
                String(product.category || "").toLowerCase()
            )
        );

        setPublicCache(res, 300);

        return res.json(
            productCategories.filter(category =>
                existingCategories.has(category.toLowerCase())
            )
        );

    } catch (err) {
        console.error("Get Categories Error:", err);

        return res.status(500).json({
            msg: "Error fetching categories"
        });
    }
});


/* =========================================================
   3. GET RELATED PRODUCTS
   ========================================================= */

router.get("/related/:id", async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({
                msg: "Invalid product ID format"
            });
        }

        const products = await getCatalog();

        const currentProduct = products.find(
            product => String(product._id) === String(req.params.id)
        );

        if (!currentProduct) {
            return res.status(404).json({
                msg: "Product not found"
            });
        }

        const category = String(
            currentProduct.category || ""
        ).toLowerCase();

        let related = products.filter(
            product =>
                String(product._id) !== String(currentProduct._id) &&
                String(product.category || "").toLowerCase() === category
        );

        related = sortProducts(related, "featured");

        if (related.length < 4) {
            const seen = new Set(
                related.map(product => String(product._id))
            );

            seen.add(String(currentProduct._id));

            const fallback = sortProducts(products, "featured")
                .filter(product => !seen.has(String(product._id)));

            related = related.concat(fallback);
        }

        setPublicCache(res, 60);

        return res.json(related.slice(0, 4));

    } catch (err) {
        console.error("Get Related Products Error:", err);

        return res.status(500).json({
            msg: "Server error fetching related products"
        });
    }
});


/* =========================================================
   4. GET SINGLE PRODUCT
   ========================================================= */

router.get("/:id", async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({
                msg: "Invalid product ID format"
            });
        }

        const products = await getCatalog();

        const product = products.find(
            item => String(item._id) === String(req.params.id)
        );

        if (!product) {
            return res.status(404).json({
                msg: "Product not found"
            });
        }

        setPublicCache(res, 60);

        return res.json(product);

    } catch (err) {
        console.error("Get Single Product Error:", err);

        return res.status(500).json({
            msg: "Server error fetching product"
        });
    }
});


/* =========================================================
   5. ADD PRODUCT
   ========================================================= */

router.post(
    "/add",
    auth,
    admin,
    upload.array("images", 6),
    async (req, res) => {
        let uploadedAssets = [];

        try {
            const {
                name,
                price,
                originalPrice,
                description,
                category,
                stock,
                sizes,
                colors,
                featured
            } = req.body;

            const parsedPrice = Number(price);

            const parsedOrigPrice = originalPrice
                ? Number(originalPrice)
                : Math.round(parsedPrice * 1.35);

            const parsedStock =
                stock !== undefined && stock !== ""
                    ? Number(stock)
                    : 25;

            const parsedRating = parseRating(req.body.rating);

            if (!name || !name.trim()) {
                return res.status(400).json({
                    msg: "Product name is required"
                });
            }

            if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
                return res.status(400).json({
                    msg: "Product price must be greater than zero"
                });
            }

            if (
                !Number.isFinite(parsedOrigPrice) ||
                parsedOrigPrice < parsedPrice
            ) {
                return res.status(400).json({
                    msg:
                        "Original price must be equal to or greater than the selling price"
                });
            }

            if (
                !Number.isInteger(parsedStock) ||
                parsedStock < 0
            ) {
                return res.status(400).json({
                    msg: "Stock must be a non-negative whole number"
                });
            }

            if (
                !Number.isFinite(parsedRating) ||
                parsedRating < 0 ||
                parsedRating > 5
            ) {
                return res.status(400).json({
                    msg: "Product rating must be between 0 and 5"
                });
            }

            if (
                !productCategories.includes(
                    String(category || "").trim()
                )
            ) {
                return res.status(400).json({
                    msg:
                        `Choose a valid product category: ${productCategories.join(", ")}`
                });
            }

            uploadedAssets = await uploadProductImages(
                req.files || []
            );

            const uploadedImages =
                uploadedAssets.map(asset => asset.url);

            let finalImages = uploadedImages;

            if (finalImages.length === 0) {
                if (req.body.imageUrl) {
                    finalImages = [req.body.imageUrl];
                } else {
                    finalImages = [
                        "/uploads/1780399038393-IMG_20250917_085603.png"
                    ];
                }
            }

            const parsedSizes = sizes
                ? parseList(sizes)
                : ["S", "M", "L", "XL", "XXL"];

            const parsedColors = colors
                ? parseList(colors)
                : [
                    "Black",
                    "White",
                    "Navy Blue",
                    "Olive Green"
                ];

            const newProduct = new Product({
                name: name.trim(),
                price: parsedPrice,
                originalPrice: parsedOrigPrice,
                images: finalImages,
                description:
                    description ||
                    "Premium Pathaan Collection fashion wear.",
                category: category.trim(),
                stock: parsedStock,
                inStock: parsedStock > 0,
                sizes: parsedSizes.length
                    ? parsedSizes
                    : ["M", "L", "XL"],
                colors: parsedColors.length
                    ? parsedColors
                    : ["Black", "White"],
                rating: parsedRating,
                featured:
                    featured === "true" ||
                    featured === true
            });

            await newProduct.save();

            invalidateCatalogCache();

            return res.status(201).json({
                msg: "Product added successfully",
                product: newProduct
            });

        } catch (err) {
            console.error("Add Product Error:", err);

            await deleteCloudinaryAssets(
                uploadedAssets.map(asset => asset.publicId)
            );

            return res.status(500).json({
                msg:
                    "Server error while adding product: " +
                    err.message
            });
        }
    }
);


/* =========================================================
   6. UPDATE PRODUCT
   ========================================================= */

router.put(
    "/:id",
    auth,
    admin,
    upload.array("images", 6),
    async (req, res) => {
        let uploadedAssets = [];
        let replacedImages = [];

        try {
            if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
                return res.status(400).json({
                    msg: "Invalid product ID"
                });
            }

            const product =
                await Product.findById(req.params.id);

            if (!product) {
                return res.status(404).json({
                    msg: "Product not found"
                });
            }

            const {
                name,
                price,
                originalPrice,
                category,
                description,
                stock,
                sizes,
                colors,
                featured,
                rating
            } = req.body;

            if (name !== undefined) {
                if (!name.trim()) {
                    return res.status(400).json({
                        msg: "Product name cannot be empty"
                    });
                }

                product.name = name.trim();
            }

            if (price !== undefined) {
                const parsedPrice = Number(price);

                if (
                    !Number.isFinite(parsedPrice) ||
                    parsedPrice <= 0
                ) {
                    return res.status(400).json({
                        msg: "Product price must be greater than zero"
                    });
                }

                product.price = parsedPrice;
            }

            if (
                originalPrice !== undefined &&
                originalPrice !== ""
            ) {
                const parsedOrigPrice =
                    Number(originalPrice);

                if (
                    !Number.isFinite(parsedOrigPrice) ||
                    parsedOrigPrice <
                    (price !== undefined
                        ? Number(price)
                        : product.price)
                ) {
                    return res.status(400).json({
                        msg:
                            "Original price must be equal to or greater than the selling price"
                    });
                }

                product.originalPrice =
                    parsedOrigPrice;
            }

            if (category !== undefined) {
                const normalizedCategory =
                    category.trim();

                if (
                    !productCategories.includes(
                        normalizedCategory
                    )
                ) {
                    return res.status(400).json({
                        msg:
                            `Choose a valid product category: ${productCategories.join(", ")}`
                    });
                }

                product.category =
                    normalizedCategory;
            }

            if (description) {
                product.description = description;
            }

            if (stock !== undefined) {
                const parsedStock =
                    Number(stock);

                if (
                    !Number.isInteger(parsedStock) ||
                    parsedStock < 0
                ) {
                    return res.status(400).json({
                        msg:
                            "Stock must be a non-negative whole number"
                    });
                }

                product.stock = parsedStock;
                product.inStock =
                    product.stock > 0;
            }

            if (rating !== undefined) {
                const parsedRating =
                    parseRating(rating);

                if (
                    !Number.isFinite(parsedRating) ||
                    parsedRating < 0 ||
                    parsedRating > 5
                ) {
                    return res.status(400).json({
                        msg:
                            "Product rating must be between 0 and 5"
                    });
                }

                product.rating = parsedRating;
            }

            if (sizes) {
                const parsedSizes =
                    parseList(sizes);

                if (!parsedSizes.length) {
                    return res.status(400).json({
                        msg:
                            "At least one size is required"
                    });
                }

                product.sizes =
                    parsedSizes;
            }

            if (colors) {
                const parsedColors =
                    parseList(colors);

                if (!parsedColors.length) {
                    return res.status(400).json({
                        msg:
                            "At least one color is required"
                    });
                }

                product.colors =
                    parsedColors;
            }

            if (featured !== undefined) {
                product.featured =
                    featured === "true" ||
                    featured === true;
            }

            if (
                req.files &&
                req.files.length > 0
            ) {
                replacedImages =
                    [...product.images];

                uploadedAssets =
                    await uploadProductImages(
                        req.files
                    );

                product.images =
                    uploadedAssets.map(
                        asset => asset.url
                    );
            }

            await product.save();

            invalidateCatalogCache();

            if (uploadedAssets.length > 0) {
                await deleteCloudinaryImages(
                    replacedImages
                );

                replacedImages.forEach(
                    imgPath => {
                        if (
                            imgPath &&
                            imgPath.startsWith("/uploads/")
                        ) {
                            const fullPath =
                                path.join(
                                    __dirname,
                                    "..",
                                    imgPath
                                );

                            fs.unlink(
                                fullPath,
                                err => {
                                    if (
                                        err &&
                                        err.code !== "ENOENT"
                                    ) {
                                        console.error(
                                            "Could not remove replaced product image:",
                                            err
                                        );
                                    }
                                }
                            );
                        }
                    }
                );
            }

            return res.json({
                msg:
                    "Product updated successfully",
                product
            });

        } catch (err) {
            console.error(
                "Update Product Error:",
                err
            );

            await deleteCloudinaryAssets(
                uploadedAssets.map(
                    asset => asset.publicId
                )
            );

            return res.status(500).json({
                msg:
                    "Server error while updating product"
            });
        }
    }
);


/* =========================================================
   7. DELETE PRODUCT
   ========================================================= */

router.delete(
    "/:id",
    auth,
    admin,
    async (req, res) => {
        try {
            if (
                !mongoose.Types.ObjectId.isValid(
                    req.params.id
                )
            ) {
                return res.status(400).json({
                    msg: "Invalid product ID"
                });
            }

            const product =
                await Product.findById(
                    req.params.id
                );

            if (!product) {
                return res.status(404).json({
                    msg: "Product not found"
                });
            }

            const cloudinaryImages =
                product.images.filter(
                    imgPath =>
                        imgPath &&
                        !imgPath.startsWith("/uploads/")
                );

            product.images.forEach(
                imgPath => {
                    if (
                        imgPath &&
                        imgPath.startsWith("/uploads/")
                    ) {
                        const fullPath =
                            path.join(
                                __dirname,
                                "..",
                                imgPath
                            );

                        fs.unlink(
                            fullPath,
                            err => {
                                if (
                                    err &&
                                    err.code !== "ENOENT"
                                ) {
                                    console.error(
                                        "Could not remove deleted product image:",
                                        err
                                    );
                                }
                            }
                        );
                    }
                }
            );

            await product.deleteOne();

            await deleteCloudinaryImages(
                cloudinaryImages
            );

            invalidateCatalogCache();

            return res.json({
                msg:
                    "Product deleted successfully"
            });

        } catch (err) {
            console.error(
                "Delete Product Error:",
                err
            );

            return res.status(500).json({
                msg:
                    "Server error while deleting product"
            });
        }
    }
);

module.exports = router;
