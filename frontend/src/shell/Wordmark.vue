<template>
  <!-- Neutral text wordmark for the top bar. Drawn in currentColor so it reads on the light and
       dark shell alike. -->
  <div
    class="wb-wordmark"
    aria-hidden="true"
  >
    <span class="wb-wordmark__name">WORKBENCH</span>
  </div>
</template>

<style scoped>
  .wb-wordmark {
    display: flex;
    align-items: center;
    height: 30px;
    color: currentColor;
  }

  .wb-wordmark__name {
    font-size: 1.05rem;
    font-weight: 700;
    letter-spacing: 0.14em;
    line-height: 1;
    white-space: nowrap;
  }
</style>
