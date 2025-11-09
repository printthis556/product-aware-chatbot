/* Get references to DOM elements */
const categoryFilter = document.getElementById("categoryFilter");
const productSearchInput = document.getElementById("productSearchInput");
const productsContainer = document.getElementById("productsContainer");
const selectedProductsList = document.getElementById("selectedProductsList");
const chatForm = document.getElementById("chatForm");
const generateRoutineBtn = document.getElementById("generateRoutine");
const selectedProductsHeader = document.querySelector(".selected-products h2");
const chatWindow = document.getElementById("chatWindow");
/* small helper to append messages into the chat window */
function appendMessage(text, who = "bot") {
  const div = document.createElement("div");
  div.className = `message ${who}`;
  div.textContent = text;
  chatWindow.appendChild(div);
  chatWindow.scrollTop = chatWindow.scrollHeight;
  return div;
}

// Cloudflare Worker base URL (deployed worker).
// Use this inside async functions (e.g. `await fetch(`${workerUrl}chat`, { method: 'POST', body: JSON.stringify({ messages }) })`).
const workerUrl = "https://old-paper-c5c9.mhess0308.workers.dev/";

// DO NOT perform top-level await/fetch here. Instead use the helper functions below
// to call the worker from inside async handlers.

async function callWorkerChat(messages) {
  try {
    const res = await fetch(`${workerUrl}chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages }),
    });

    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Cloudflare Worker error: ${res.status} ${txt}`);
    }

    return await res.json();
  } catch (err) {
    console.error("Error communicating with Cloudflare Worker:", err);
    throw err;
  }
}

/* callOpenAIChat will prefer the worker proxy then fallback to a direct call if needed */
async function callOpenAIChat(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error("Messages must be a non-empty array");
  }

  // try worker first
  if (workerUrl) {
    try {
      const workerData = await callWorkerChat(messages);
      const content =
        workerData?.choices?.[0]?.message?.content ||
        workerData?.choices?.[0]?.text;
      if (content) return content.trim();
      console.warn(
        "Worker returned no assistant content; falling back to direct OpenAI call."
      );
    } catch (err) {
      console.warn(
        "Worker proxy failed, falling back to direct OpenAI call:",
        err
      );
    }
  }

  // fallback direct call (requires OpenAI_API_Key in secrets.js for local dev)
  if (
    typeof OpenAI_API_Key === "undefined" ||
    OpenAI_API_Key === "REPLACE_WITH_YOUR_OPENAI_KEY"
  ) {
    const helpText = `OpenAI API key not configured. To test locally, open the file \`secrets.js\` and replace the placeholder string with your OpenAI API key (do NOT commit this file). For production, use the Cloudflare Worker proxy so the key stays secret.`;
    appendMessage(helpText, "bot");
    throw new Error("OpenAI API key missing");
  }

  const payload = {
    model: "gpt-4o",
    messages,
    max_tokens: 700,
    temperature: 0.6,
  };

  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${OpenAI_API_Key}`,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`OpenAI API error: ${res.status} ${txt}`);
  }

  const data = await res.json();
  const content =
    data?.choices?.[0]?.message?.content || data?.choices?.[0]?.text;
  return content && content.trim();
}

// modal elements (added in index.html)
const productModal = document.getElementById("productModal");
const modalImage = document.getElementById("modalImage");
const modalTitle = document.getElementById("modalTitle");
const modalDescription = document.getElementById("modalDescription");
const modalClose = document.querySelector(".modal-close");
const modalOverlay = document.querySelector(".modal-overlay");
let lastFocusedElement = null;

// currently displayed products (after filtering)
let currentlyDisplayedProducts = [];
// map to track selected products: key -> product object
let selectedProducts = new Map();

// track current filters
let currentCategory = "";
let currentSearchTerm = "";
let allProducts = [];

// conversation context holder: we keep the last generated routine text here so follow-ups can reference it
const conversationContext = {
  routineText: null,
};

// full conversation history (roles: system, user, assistant)
let conversationMessages = [];
const SYSTEM_INSTRUCTIONS =
  "You are the L'Oréal product advisor. Only answer questions related to the generated routine or topics like skincare, haircare, makeup, fragrance, and related beauty topics. If the user asks about unrelated topics, politely decline.\n\nWhen web search results are provided to you, use them as the primary source of truth and include inline citations and links in your response (for example: [1] https://...). If multiple sources are provided, clearly indicate which source supports which statement.";

/* Simple web search using DuckDuckGo Instant Answer (no API key required).
   This returns a few related topics and an abstract; results are included with titles, snippets and URLs.
   Note: this is a lightweight augmentation and does not replace a full commercial web search API like Bing or SerpAPI. */
async function webSearchDuckDuckGo(query, maxResults = 3) {
  try {
    const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(
      query
    )}&format=json&no_redirect=1&pretty=0`;
    const res = await fetch(url);
    if (!res.ok) return [];
    const data = await res.json();

    const results = [];
    // Use AbstractText / AbstractURL if available
    if (data.AbstractText) {
      results.push({
        title: data.Heading || query,
        snippet: data.AbstractText,
        url:
          data.AbstractURL ||
          `https://duckduckgo.com/?q=${encodeURIComponent(query)}`,
      });
    }

    // RelatedTopics can be an array of topics with Text and FirstURL
    const topics = data.RelatedTopics || [];
    for (let i = 0; i < topics.length && results.length < maxResults; i++) {
      const t = topics[i];
      if (t.Text && t.FirstURL) {
        results.push({
          title: t.Text.split(" - ")[0],
          snippet: t.Text,
          url: t.FirstURL,
        });
      } else if (t.Topics && Array.isArray(t.Topics)) {
        // nested topics
        for (const nt of t.Topics) {
          if (nt.Text && nt.FirstURL && results.length < maxResults) {
            results.push({
              title: nt.Text.split(" - ")[0],
              snippet: nt.Text,
              url: nt.FirstURL,
            });
          }
        }
      }
    }

    return results.slice(0, maxResults);
  } catch (e) {
    console.warn("Web search failed", e);
    return [];
  }
}

function formatWebResultsForPrompt(query, results) {
  if (!results || results.length === 0) return "";
  const lines = [`Web search results for: "${query}"`];
  results.forEach((r, idx) => {
    lines.push(`${idx + 1}. ${r.title}\n   ${r.snippet}\n   ${r.url}`);
  });
  return lines.join("\n");
}

function loadConversationMessages() {
  try {
    const raw = localStorage.getItem("conversationMessages");
    if (raw) {
      conversationMessages = JSON.parse(raw);
    }
  } catch (e) {
    console.warn("Could not load conversation from storage", e);
    conversationMessages = [];
  }
  // ensure there's at least one system instruction
  if (!conversationMessages || conversationMessages.length === 0) {
    conversationMessages = [{ role: "system", content: SYSTEM_INSTRUCTIONS }];
  }
}

function saveConversationMessages() {
  try {
    localStorage.setItem(
      "conversationMessages",
      JSON.stringify(conversationMessages)
    );
  } catch (e) {
    console.warn("Could not save conversation to storage", e);
  }
}

function addUserMessageToHistory(content) {
  conversationMessages.push({ role: "user", content });
  saveConversationMessages();
}

function addAssistantMessageToHistory(content) {
  conversationMessages.push({ role: "assistant", content });
  saveConversationMessages();
  // render for the user
  renderBotResponse(content);
}

// load on start
loadConversationMessages();

/* Render stored conversation into the chat window so history is visible after reload */
function renderConversationFromHistory() {
  try {
    chatWindow.innerHTML = "";
    conversationMessages.forEach((m) => {
      if (!m || !m.role) return;
      if (m.role === "system") return; // skip system messages in the UI
      if (m.role === "user") {
        appendMessage(m.content, "user");
      } else if (m.role === "assistant") {
        // render assistant content using the same renderer so structured routines show nicely
        renderBotResponse(m.content);
        // keep last assistant message as routineText so follow-ups can reference it
        conversationContext.routineText = m.content;
      }
    });
  } catch (e) {
    console.warn("Could not render conversation history", e);
  }
}

// render any stored conversation on startup
renderConversationFromHistory();

/* Add a Clear Conversation button to the chat header and wire its handler */
function ensureClearConversationButton() {
  const header = document.querySelector(".chatbox h2");
  if (!header) return;
  // avoid adding multiple buttons
  if (document.getElementById("clearConversationBtn")) return;

  const btn = document.createElement("button");
  btn.id = "clearConversationBtn";
  btn.type = "button";
  btn.className = "clear-convo-btn";
  btn.textContent = "Clear Conversation";
  btn.setAttribute("aria-label", "Clear conversation history");
  btn.style.marginLeft = "12px";
  // open the in-page modal instead of a native confirm
  btn.addEventListener("click", () => {
    const modal = document.getElementById("clearConversationModal");
    if (!modal) return;
    modal.setAttribute("aria-hidden", "false");
    // focus the modal's cancel button for keyboard users
    const cancel = document.getElementById("cancelClearConvo");
    if (cancel) cancel.focus();
  });

  header.appendChild(btn);
}

ensureClearConversationButton();

/* Clear conversation modal behavior */
const clearModal = document.getElementById("clearConversationModal");
const confirmClearBtn = document.getElementById("confirmClearConvo");
const cancelClearBtn = document.getElementById("cancelClearConvo");
const clearModalClose = clearModal?.querySelector(".modal-close");

function closeClearConversationModal() {
  if (!clearModal) return;
  clearModal.setAttribute("aria-hidden", "true");
}

function performClearConversation() {
  // reset conversationMessages to only the system instruction
  conversationMessages = [{ role: "system", content: SYSTEM_INSTRUCTIONS }];
  saveConversationMessages();

  // clear routine and UI
  conversationContext.routineText = null;
  chatWindow.innerHTML = "";
  closeClearConversationModal();
}

confirmClearBtn?.addEventListener("click", performClearConversation);
cancelClearBtn?.addEventListener("click", closeClearConversationModal);
clearModalClose?.addEventListener("click", closeClearConversationModal);
// allow clicking the overlay to close
clearModal?.querySelector(".modal-overlay")?.addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeClearConversationModal();
});
document.addEventListener("keydown", (e) => {
  if (
    e.key === "Escape" &&
    clearModal &&
    clearModal.getAttribute("aria-hidden") === "false"
  ) {
    closeClearConversationModal();
  }
});

/* Persist selected products in localStorage so selection survives reloads */
function loadSelectedProductsFromStorage() {
  try {
    const raw = localStorage.getItem("selectedProducts");
    if (raw) {
      const arr = JSON.parse(raw);
      // rebuild the map
      selectedProducts = new Map();
      arr.forEach((p) => {
        const key = p.id ?? p.name;
        selectedProducts.set(key, p);
      });
      return;
    }
  } catch (e) {
    console.warn("Could not load selected products from storage", e);
  }
  selectedProducts = new Map();
}

function saveSelectedProductsToStorage() {
  try {
    const arr = Array.from(selectedProducts.values());
    localStorage.setItem("selectedProducts", JSON.stringify(arr));
  } catch (e) {
    console.warn("Could not save selected products to storage", e);
  }
}

/* Call the deployed Cloudflare Worker chat proxy.
   Expects the worker to expose POST /chat and to proxy to OpenAI using a server-side secret.
   Returns the parsed JSON response from the worker. Throws on network or HTTP errors. */
async function callWorkerChat(messages) {
  try {
    const res = await fetch(`${workerUrl}chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages }),
    });

    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Cloudflare Worker error: ${res.status} ${txt}`);
    }

    return await res.json();
  } catch (err) {
    console.error("Error communicating with Cloudflare Worker:", err);
    throw err;
  }
}

/* Generic chat caller that prefers the Cloudflare Worker proxy and falls back to a
   direct client-side OpenAI call if the worker fails or is unreachable. */
async function callOpenAIChat(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error("Messages must be a non-empty array");
  }

  // First, try the Cloudflare Worker proxy if a workerUrl is configured.
  if (typeof workerUrl === "string" && workerUrl.length > 0) {
    try {
      const workerData = await callWorkerChat(messages);
      const content =
        workerData?.choices?.[0]?.message?.content ||
        workerData?.choices?.[0]?.text;
      if (content) return content.trim();
      // if worker returned something unexpected, fall through to client-side call
      console.warn(
        "Worker returned no assistant content, falling back to direct OpenAI call."
      );
    } catch (err) {
      // worker failed; log and fall back to direct OpenAI call
      console.warn(
        "Worker proxy failed, falling back to direct OpenAI call:",
        err
      );
    }
  }

  // Fallback: direct OpenAI call (requires local secrets.js providing OpenAI_API_Key)
  if (
    typeof OpenAI_API_Key === "undefined" ||
    OpenAI_API_Key === "REPLACE_WITH_YOUR_OPENAI_KEY"
  ) {
    const helpText = `OpenAI API key not configured. To test locally, open the file \`secrets.js\` and replace the placeholder string with your OpenAI API key (do NOT commit this file). For production, use the Cloudflare Worker proxy so the key stays secret.`;
    appendMessage(helpText, "bot");
    throw new Error("OpenAI API key missing");
  }

  const payload = {
    model: "gpt-4o",
    messages,
    max_tokens: 700,
    temperature: 0.6,
  };

  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${OpenAI_API_Key}`,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`OpenAI API error: ${res.status} ${txt}`);
  }

  const data = await res.json();
  const content =
    data?.choices?.[0]?.message?.content || data?.choices?.[0]?.text;
  return content && content.trim();
}

/* Show initial placeholder until user selects a category or searches */
productsContainer.innerHTML = `
  <div class="placeholder-message">
    Select a category or search for products
  </div>
`;

/* Load product data from JSON file */
async function loadProducts() {
  const response = await fetch("products.json");
  const data = await response.json();
  return data.products;
}

/* Filter products based on category and search term */
function filterProducts(products, category, searchTerm) {
  let filtered = products;
  
  // filter by category if one is selected
  if (category) {
    filtered = filtered.filter((product) => product.category === category);
  }
  
  // filter by search term if one is provided
  if (searchTerm && searchTerm.trim()) {
    const term = searchTerm.toLowerCase().trim();
    filtered = filtered.filter((product) => {
      // search in name, brand, category, and description
      const name = (product.name || "").toLowerCase();
      const brand = (product.brand || "").toLowerCase();
      const category = (product.category || "").toLowerCase();
      const description = (product.description || "").toLowerCase();
      
      return name.includes(term) || 
             brand.includes(term) || 
             category.includes(term) || 
             description.includes(term);
    });
  }
  
  return filtered;
}

/* Apply current filters and display products */
async function applyFiltersAndDisplay() {
  if (!allProducts || allProducts.length === 0) {
    allProducts = await loadProducts();
  }
  
  const filtered = filterProducts(allProducts, currentCategory, currentSearchTerm);
  
  // show message if no filters applied
  if (!currentCategory && !currentSearchTerm) {
    productsContainer.innerHTML = `
      <div class="placeholder-message">
        Select a category or search for products
      </div>
    `;
    return;
  }
  
  // show message if no results
  if (filtered.length === 0) {
    productsContainer.innerHTML = `
      <div class="placeholder-message">
        No products found matching your criteria
      </div>
    `;
    return;
  }
  
  displayProducts(filtered);
}

/* Create HTML for displaying product cards */
function displayProducts(products) {
  // remember what's displayed so click handlers can reference the product
  currentlyDisplayedProducts = products;

  productsContainer.innerHTML = products
    .map(
      (product, i) => `
    <div class="product-card" data-index="${i}">
      <img src="${escapeHtml(product.image || "")}" alt="${escapeHtml(
        product.name || ""
      )}">
      <div class="product-info">
        <h3>${escapeHtml(product.name || "")}</h3>
        <p class="product-brand">${escapeHtml(product.brand || "")}</p>
        <button class="desc-btn" type="button" data-index="${i}" aria-label="About ${escapeHtml(
        product.name || "product"
      )}">About this product</button>
      </div>
    </div>
  `
    )
    .join("");

  // reflect any previously selected products in the displayed list
  // (use name as fallback key if product.id is not present)
  Array.from(productsContainer.querySelectorAll(".product-card")).forEach(
    (card) => {
      const idx = Number(card.dataset.index);
      const p = currentlyDisplayedProducts[idx];
      const key = p.id ?? p.name;
      if (selectedProducts.has(key)) card.classList.add("selected");
    }
  );
}

/* Filter and display products when category changes */
categoryFilter.addEventListener("change", async (e) => {
  currentCategory = e.target.value;
  await applyFiltersAndDisplay();
});

/* Filter and display products as user types in search */
productSearchInput.addEventListener("input", async (e) => {
  currentSearchTerm = e.target.value;
  await applyFiltersAndDisplay();
});

/* Clicking a product card toggles selection */
productsContainer.addEventListener("click", (e) => {
  // If the click originated from the description button, open the modal and don't toggle selection.
  const descBtn = e.target.closest(".desc-btn");
  if (descBtn) {
    const idx = Number(descBtn.dataset.index);
    const product = currentlyDisplayedProducts[idx];
    if (product) openModal(product);
    return;
  }

  const card = e.target.closest(".product-card");
  if (!card) return;
  const idx = Number(card.dataset.index);
  const product = currentlyDisplayedProducts[idx];
  if (!product) return;

  const key = product.id ?? product.name;
  if (selectedProducts.has(key)) {
    selectedProducts.delete(key);
    card.classList.remove("selected");
  } else {
    selectedProducts.set(key, product);
    card.classList.add("selected");
  }

  // persist and re-render
  saveSelectedProductsToStorage();
  renderSelectedProducts();
});

/* Modal open / close logic */
function openModal(product) {
  if (!productModal) return;
  lastFocusedElement = document.activeElement;
  modalImage.src = product.image || "";
  modalImage.alt = product.name || "Product image";
  modalTitle.textContent = product.name || "";
  modalDescription.textContent =
    product.description || "No description available.";
  productModal.setAttribute("aria-hidden", "false");
  // focus close button for keyboard users
  modalClose?.focus();
}

function closeModal() {
  if (!productModal) return;
  productModal.setAttribute("aria-hidden", "true");
  modalImage.src = "";
  // return focus to the last focused element
  if (lastFocusedElement && typeof lastFocusedElement.focus === "function")
    lastFocusedElement.focus();
}

modalClose?.addEventListener("click", closeModal);
modalOverlay?.addEventListener("click", (e) => {
  if (e.target === modalOverlay) closeModal();
});
document.addEventListener("keydown", (e) => {
  if (
    e.key === "Escape" &&
    productModal &&
    productModal.getAttribute("aria-hidden") === "false"
  )
    closeModal();
});

/* render the selected products list */
function renderSelectedProducts() {
  // update header count
  const count = selectedProducts.size;
  if (selectedProductsHeader) {
    selectedProductsHeader.innerHTML = `Selected Products ${
      count > 0 ? `<span class="count-badge">${count}</span>` : ""
    }`;
    // show a Clear All button when there are selected products
    if (count > 0) {
      selectedProductsHeader.innerHTML += ` <button id="clearAllBtn" class="clear-all-btn" aria-label="Clear all selected products">Clear All</button>`;
    }
  }

  // enable/disable Generate Routine button
  if (generateRoutineBtn) generateRoutineBtn.disabled = count === 0;

  if (count === 0) {
    selectedProductsList.innerHTML =
      '<div class="placeholder-message">No products selected</div>';
    return;
  }

  selectedProductsList.innerHTML = Array.from(selectedProducts.values())
    .map((p) => {
      const key = p.id ?? p.name;
      const img = p.image
        ? `<img class="pill-thumb" src="${escapeHtml(
            p.image
          )}" alt="${escapeHtml(p.name)}"/>`
        : "";
      const brand = p.brand
        ? `<div class="pill-brand">${escapeHtml(p.brand)}</div>`
        : "";
      const encodedKey = encodeKey(key);
      return `<div class="product-pill" data-key="${encodedKey}">${img}<div class="pill-meta"><div class="pill-name">${escapeHtml(
        p.name
      )}</div>${brand}</div><button type="button" class="remove-btn" aria-label="Remove ${escapeHtml(
        p.name
      )}">✕</button></div>`;
    })
    .join(" ");
}

/* allow removing from the selected list by clicking the pill's remove button (✕) */
selectedProductsList.addEventListener("click", (e) => {
  // only act when the remove button (or its children) was clicked
  const removeBtn = e.target.closest(".remove-btn");
  if (!removeBtn) return;

  // prevent other handlers from firing
  e.stopPropagation();
  e.preventDefault();

  const pill = removeBtn.closest(".product-pill");
  if (!pill) return;
  const encoded = pill.dataset.key;
  if (!encoded) return;
  const key = decodeKey(encoded);

  // remove from map
  selectedProducts.delete(key);

  // unmark any displayed card that matches
  const cards = productsContainer.querySelectorAll(".product-card");
  cards.forEach((card) => {
    const idx = Number(card.dataset.index);
    const p = currentlyDisplayedProducts[idx];
    const k = p.id ?? p.name;
    if (k === key) card.classList.remove("selected");
  });

  renderSelectedProducts();
  saveSelectedProductsToStorage();
});

// handle Clear All button via event delegation (safe to register once)
document.addEventListener("click", (e) => {
  if (!e.target) return;
  if (e.target.matches && e.target.matches("#clearAllBtn")) {
    // confirm before clearing
    const ok = window.confirm(
      "Clear all selected products? This will remove them from your saved list."
    );
    if (!ok) return;

    // clear map, storage and UI
    selectedProducts.clear();
    saveSelectedProductsToStorage();

    // unmark any visible cards
    const cards = productsContainer.querySelectorAll(".product-card");
    cards.forEach((card) => card.classList.remove("selected"));

    renderSelectedProducts();
  }
});

/* small helper to escape html when injecting names into the pill */
function escapeHtml(str) {
  return String(str).replace(
    /[&<>"'`]/g,
    (s) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
        "`": "&#96;",
      }[s])
  );
}

/* Utility: linkifyHtml
   Safely escape input and convert http(s) URLs to clickable anchors.
   Provided as a global helper because some code paths or third-party snippets
   may expect a `linkifyHtml` function to exist. This avoids runtime
   ReferenceErrors and centralizes linkifying behavior.
*/
function linkifyHtml(text) {
  if (text == null) return "";
  const escaped = escapeHtml(String(text));
  // convert http(s) URLs into safe anchors
  return escaped.replace(/(https?:\/\/[\w@\-./?=%&#:+,;~()\[\]]+)/g, (m) => {
    const href = m;
    return `<a href="${href}" target="_blank" rel="noopener noreferrer">${m}</a>`;
  });
}

/* helpers to safely encode/decode keys for use in data-* attributes */
function encodeKey(key) {
  try {
    return btoa(unescape(encodeURIComponent(String(key))));
  } catch (e) {
    return encodeURIComponent(String(key));
  }
}

function decodeKey(encoded) {
  try {
    return decodeURIComponent(escape(atob(String(encoded))));
  } catch (e) {
    try {
      return decodeURIComponent(String(encoded));
    } catch (e2) {
      return String(encoded);
    }
  }
}

/* Render assistant responses in a friendly, structured way.
   If the assistant returns a JSON object with a `routine` array, render numbered steps.
   Otherwise, fall back to rendering the raw text while preserving line breaks. */
function renderBotResponse(content) {
  if (!content) return;

  // try to parse JSON directly
  let parsed = null;
  try {
    parsed = JSON.parse(content);
  } catch (e) {
    // attempt to extract a JSON object substring if the model wrapped JSON in text
    const match = content.match(/(\{[\s\S]*\})/);
    if (match) {
      try {
        parsed = JSON.parse(match[1]);
      } catch (e2) {
        parsed = null;
      }
    }
  }

  if (parsed && parsed.routine && Array.isArray(parsed.routine)) {
    // build a human-friendly block
    const container = document.createElement("div");
    container.className = "message bot structured";

    const ul = document.createElement("ol");
    parsed.routine.forEach((step) => {
      const li = document.createElement("li");
      const instr = document.createElement("div");
      instr.className = "step-instruction";
      instr.innerHTML = escapeHtml(step.instruction || step.text || "");

      const meta = document.createElement("div");
      meta.className = "step-meta";
      const products = (step.products || []).map(escapeHtml).join(", ");
      if (products) meta.innerHTML = `<strong>Products:</strong> ${products}`;
      if (step.note)
        meta.innerHTML += `<div class="step-note">${escapeHtml(
          step.note
        )}</div>`;

      li.appendChild(instr);
      if (meta.innerHTML) li.appendChild(meta);
      ul.appendChild(li);
    });

    container.appendChild(ul);
    chatWindow.appendChild(container);
    chatWindow.scrollTop = chatWindow.scrollHeight;
    return;
  }

  // fallback: preserve paragraphs / line breaks and linkify URLs
  const el = document.createElement("div");
  el.className = "message bot";
  // escape HTML, then convert URLs into anchors and line breaks to <br>
  let escaped = escapeHtml(content);
  // linkify http(s) URLs
  escaped = escaped.replace(/(https?:\/\/[\w@\-./?=%&#:+,;~()\[\]]+)/g, (m) => {
    return `<a href="${m}" target="_blank" rel="noopener noreferrer">${m}</a>`;
  });
  el.innerHTML = escaped.replace(/\n{2,}/g, "\n\n").replace(/\n/g, "<br>");
  chatWindow.appendChild(el);
  chatWindow.scrollTop = chatWindow.scrollHeight;
}

/* Chat form submission handler - follow-up questions */
chatForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const input = document.getElementById("userInput");
  const text = input.value.trim();
  if (!text) return;

  // show the user's message in the UI and history
  appendMessage(text, "user");
  addUserMessageToHistory(text);
  input.value = "";

  (async () => {
    const loadingEl = appendMessage("Thinking…", "bot");
    try {
      // detect if the user's question likely needs a fresh web search
      const searchKeywords = [
        /latest/i,
        /current/i,
        /price/i,
        /availability/i,
        /where\b/i,
        /buy\b/i,
        /stock/i,
        /launch/i,
        /new\b/i,
        /today/i,
        /review/i,
        /reviews\b/i,
      ];
      const needsSearch = searchKeywords.some((rx) => rx.test(text));

      let messagesToSend = [...conversationMessages];
      if (needsSearch) {
        // perform a quick web search for the user's query and include the results in the prompt
        const results = await webSearchDuckDuckGo(text, 3);
        const webText = formatWebResultsForPrompt(text, results);
        if (webText) {
          // insert a system message containing the web results so the model uses it
          messagesToSend = [
            conversationMessages[0],
            ...conversationMessages.slice(1),
            { role: "system", content: webText },
          ];
        }
      }

      // send the (possibly augmented) conversation history to the model
      const reply = await callOpenAIChat(messagesToSend);
      loadingEl.remove();
      if (reply) {
        // store the follow-up Q/A in context and history
        conversationContext.lastQ = text;
        conversationContext.lastA = reply;
        addAssistantMessageToHistory(reply);
      } else {
        appendMessage("No response from the assistant.", "bot");
      }
    } catch (err) {
      loadingEl.remove();
      appendMessage("Error: " + (err.message || err), "bot");
      console.error(err);
    }
  })();
});

// initialize selected products UI (load persisted selections first)
loadSelectedProductsFromStorage();
renderSelectedProducts();

/* Send selected products to OpenAI to generate a routine */
async function callOpenAIForRoutine(selectedArray) {
  if (!Array.isArray(selectedArray) || selectedArray.length === 0) {
    throw new Error("No selected products provided");
  }
  // add the detailed user content to history (so follow-ups can reference it)
  const systemPrompt = `You are an expert product advisor. Given a list of products (name, brand, category, description) produce a clear step-by-step routine for a user. Return the routine as friendly, numbered steps with brief reason for each step. Keep it concise.`;

  const userContent = `Here are the selected products as JSON. Use only these products to build a routine. Reply with a JSON object {"routine": [ {"step":1, "instruction":"..." , "products":["Product name"] , "note":"..."}, ... ] } or a readable numbered list if JSON is not possible.\n\n${JSON.stringify(
    selectedArray,
    null,
    2
  )}`;

  // add the user-level JSON to conversation history
  addUserMessageToHistory(userContent);

  // construct messages for this call: prefer the special system prompt for routines,
  // Attempt to augment the prompt with live web search results for each product name.
  const webSections = [];
  for (const p of selectedArray.slice(0, 6)) {
    const q = p.name || p.brand || `${p.brand} ${p.name}`;
    if (!q) continue;
    // run a small search per product (limit total cost/time)
    // we run searches in sequence to simplify rate-limits on the free API
    // and to keep the payload compact.
    // eslint-disable-next-line no-await-in-loop
    const res = await webSearchDuckDuckGo(q, 2);
    const section = formatWebResultsForPrompt(q, res);
    if (section) webSections.push(section);
  }

  const webResultsText =
    webSections.length > 0
      ? `LIVE WEB SEARCH RESULTS (DuckDuckGo):\n\n${webSections.join("\n\n")}`
      : "";

  // construct messages for this call: special system prompt for routines first,
  // then include any webResultsText as a system message, and finally include the stored conversation
  const messages = [
    { role: "system", content: systemPrompt },
    ...(webResultsText ? [{ role: "system", content: webResultsText }] : []),
    ...conversationMessages.filter((m) => m.role !== "system"),
  ];

  // call the unified chat function which already checks the key
  const reply = await callOpenAIChat(messages);

  // save assistant reply into history and as the routine text
  if (reply) {
    addAssistantMessageToHistory(reply);
    conversationContext.routineText = reply;
  }

  return reply;
}

// wire up Generate Routine button
generateRoutineBtn?.addEventListener("click", async (e) => {
  e.preventDefault();
  const selectedArray = Array.from(selectedProducts.values()).map((p) => ({
    name: p.name,
    brand: p.brand,
    category: p.category,
    description: p.description,
  }));

  if (selectedArray.length === 0) {
    appendMessage(
      "Please select at least one product before generating a routine.",
      "bot"
    );
    return;
  }

  // show user action and a loading indicator
  appendMessage("Generating routine for selected products…", "user");
  const loadingEl = appendMessage("Thinking…", "bot");

  try {
    const reply = await callOpenAIForRoutine(selectedArray);
    loadingEl.remove();
    if (!reply) appendMessage("No routine returned by the AI.", "bot");
  } catch (err) {
    loadingEl.remove();
    appendMessage("Error generating routine: " + (err.message || err), "bot");
    console.error(err);
  }
});
