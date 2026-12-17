import React from 'react';
import Layout from '@theme/Layout';
import { translate } from '@docusaurus/Translate';
import BrowserOnly from '@docusaurus/BrowserOnly';
import CapstoneShowcase from '@site/src/components/CapstoneShowcase';
import styles from '@site/src/components/CapstoneShowcase/styles.module.css';

export default function CapstoneShowcasePage() {
  return (
    <Layout
      title={translate({
        id: 'capstoneShowcase.pageTitle',
        message: 'TECHNEST 2026 Capstone Showcase',
      })}
      description={translate({
        id: 'capstoneShowcase.pageDescription',
        message:
          'TECHNEST 2026 capstone projects with frozen awards and non-unique anonymous reactions that never affect project order.',
      })}
    >
      <BrowserOnly fallback={<div className={styles.pageWrapper} />}>
        {() => <CapstoneShowcase />}
      </BrowserOnly>
    </Layout>
  );
}
